/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import type { SchemaCache } from '../cache/store';
import type { FetchOutcome, SchemaFetcher } from '../fetch/http';
import type { ResolvedConfig } from '../util/config';
import type { Logger } from '../util/logger';
import { isRemoteUri, stripFragment } from '../util/hash';
import { isTrustedUrl } from '../util/trust';

/**
 * 单个 schema 的加载状态。
 *
 * - `fresh`          ：本次用网络结果，内容是最新的
 * - `revalidated`    ：服务端 304，缓存仍然有效
 * - `cached`         ：命中缓存（等待请求中）
 * - `stale-serving`  ：宽限期已过，先返回旧缓存，请求仍在进行
 * - `stale-failed`   ：请求失败，退回旧缓存继续可用
 * - `missing-failed` ：请求失败且没有缓存
 * - `blocked`        ：安全策略拒绝（未开启下载 / 不在可信域名 / 工作区未信任）
 */
export type SchemaLoadState =
	| 'fresh'
	| 'revalidated'
	| 'cached'
	| 'stale-serving'
	| 'stale-failed'
	| 'missing-failed'
	| 'blocked';

export interface SchemaStatus {
	uri: string;
	state: SchemaLoadState;
	error?: string;
	loading: boolean;
	/** 内容来自缓存时，该缓存最后一次校验成功的时间戳。 */
	cachedAt?: number;
	/** 最近一次成功拿到内容的时间。 */
	updatedAt?: number;
	retryable: boolean;
}

export interface ResolvedSchemaContent {
	uri: string;
	content: string;
	state: SchemaLoadState;
}

interface UriState {
	status: SchemaStatus;
	/** 在途加载，用于去重，避免多个文档同时触发同一 URL 的请求。 */
	inFlight?: Promise<ResolvedSchemaContent | undefined>;
}

const BLOCKED_NO_DOWNLOAD = '未启用 schema 下载（json.schemaDownload.enable）';
const BLOCKED_UNTRUSTED = '目标域名不在可信列表（json.schemaDownload.trustedDomains）';
const BLOCKED_UNTRUSTED_WORKSPACE = '工作区未受信任，已禁止下载 schema';

/**
 * Schema 内容提供者。取代内置 JSON 扩展中「client 侧 xhr + 简易 etag 缓存」的那一段，
 * 是缓存与网络策略的唯一入口。
 *
 * 加载策略（对应设置 `jsonSchemaCache.gracePeriodMs`）：
 * 1. 总是先发请求（带 ETag / Last-Modified 条件头），并与宽限期竞速；
 * 2. 请求在宽限期内返回 → 立即按结果处理（200 更新并使用新内容，304 用缓存）；
 * 3. 超过宽限期 → 有缓存就先返回缓存，响应抵达后再处理：
 *    200 写入缓存并触发 `onDidUpdate`（上层热刷新诊断），失败则继续用旧缓存；
 * 4. 宽限期为 0 → 有缓存时立刻返回缓存，纯后台刷新。
 */
export class SchemaContentProvider implements vscode.Disposable {
	private readonly states = new Map<string, UriState>();
	/** 本地（vscode:// / file://）schema 的一次性读取失败，避免重复读取与反复报错。 */
	private readonly localFailures = new Map<string, string>();
	private readonly onDidUpdateEmitter = new vscode.EventEmitter<string[]>();
	/** schema 内容变化（需要热刷新诊断）时触发。 */
	readonly onDidUpdate = this.onDidUpdateEmitter.event;
	private readonly onDidChangeStatusEmitter = new vscode.EventEmitter<void>();
	readonly onDidChangeStatus = this.onDidChangeStatusEmitter.event;

	constructor(
		private cache: SchemaCache,
		private fetcher: SchemaFetcher,
		private config: ResolvedConfig,
		private readonly log: Logger,
	) { }

	updateConfig(config: ResolvedConfig): void {
		this.config = config;
		this.fetcher.applyProxy();
	}

	private state(uri: string): UriState {
		let state = this.states.get(uri);
		if (!state) {
			state = { status: { uri, state: 'cached', loading: false, retryable: false } };
			this.states.set(uri, state);
		}
		return state;
	}

	getStatus(uri: string): SchemaStatus {
		return this.state(uri).status;
	}

	getStatuses(uris: string[]): SchemaStatus[] {
		return uris.map(uri => this.state(uri).status);
	}

	private setStatus(uri: string, patch: Partial<SchemaStatus>): void {
		const state = this.state(uri);
		const next: SchemaStatus = { ...state.status, ...patch, uri };
		if (JSON.stringify(next) === JSON.stringify(state.status)) {
			return;
		}
		state.status = next;
		this.onDidChangeStatusEmitter.fire();
	}

	/**
	 * 解析 schema 内容，作为 `vscode-json-languageservice` 的 `schemaRequestService` 入口。
	 * 返回 undefined 表示无法提供内容（无缓存且加载失败，或被安全策略阻止）。
	 */
	async resolve(uri: string): Promise<ResolvedSchemaContent | undefined> {
		const key = stripFragment(uri);

		// vscode:// 内置 schema、file:// 本地文件不走网络与缓存。
		if (!isRemoteUri(key)) {
			return this.resolveLocal(key);
		}

		const state = this.state(key);
		if (state.inFlight) {
			return state.inFlight;
		}

		const blocking = this.checkBlocked(key);
		if (blocking) {
			const fallback = await this.readCache(key);
			this.setStatus(key, {
				state: 'blocked',
				error: blocking,
				loading: false,
				retryable: false,
				cachedAt: fallback?.cachedAt,
			});
			this.log.warn(`拒绝加载 schema：${key} — ${blocking}`);
			// 即使被策略拒绝，已有缓存依然可以作为兜底，避免用户的编辑体验突然中断。
			return fallback ? { uri: key, content: fallback.content, state: 'blocked' } : undefined;
		}

		state.inFlight = this.load(key).finally(() => {
			state.inFlight = undefined;
		});
		return state.inFlight;
	}

	private checkBlocked(url: string): string | undefined {
		if (!vscode.workspace.isTrusted) {
			return BLOCKED_UNTRUSTED_WORKSPACE;
		}
		if (!this.config.downloadEnabled) {
			return BLOCKED_NO_DOWNLOAD;
		}
		if (!isTrustedUrl(url, this.config.trustedDomains)) {
			return BLOCKED_UNTRUSTED;
		}
		return undefined;
	}

	private async readCache(uri: string): Promise<{ content: string; cachedAt: number } | undefined> {
		const entry = this.cache.get(uri);
		if (!entry) {
			return undefined;
		}
		const content = await this.cache.read(uri);
		if (content === undefined) {
			return undefined;
		}
		return { content, cachedAt: entry.validatedAt };
	}

	/** 发起请求并按宽限期策略落定。 */
	private async load(key: string): Promise<ResolvedSchemaContent | undefined> {
		const entry = this.cache.get(key);
		const cached = await this.readCache(key);

		this.setStatus(key, {
			state: 'cached',
			loading: true,
			error: undefined,
			cachedAt: cached?.cachedAt,
			retryable: true,
		});

		// 即使缓存还在 TTL 内也仍然发一次条件请求，这样上游更新能被及时发现。
		const fetchPromise = this.fetcher.fetch(key, {
			etag: entry?.etag,
			lastModified: entry?.lastModified,
		});

		// 宽限期内等不到结果，就先用缓存顶上（没有缓存时只能干等）。
		const outcome = await this.raceWithGrace(fetchPromise, this.config.gracePeriodMs, cached !== undefined);
		if (outcome) {
			return this.applyOutcome(key, outcome, cached);
		}

		this.setStatus(key, {
			state: 'stale-serving',
			loading: true,
			cachedAt: cached?.cachedAt,
			retryable: false,
		});
		this.log.debug(`超过宽限期，先返回缓存并继续等待响应：${key}`);

		// 后台完成：内容变化时 applyOutcome 会触发 onDidUpdate 热刷新。
		void fetchPromise.then(result => this.applyOutcome(key, result, cached));

		return cached ? { uri: key, content: cached.content, state: 'stale-serving' } : undefined;
	}

	/**
	 * 与宽限期竞速。
	 *
	 * 返回 `undefined` 表示「宽限期已过且应当走后台刷新」。
	 * 没有缓存时不存在「先用缓存顶上」，因此无论多久都必须等结果。
	 */
	private async raceWithGrace(
		fetchPromise: Promise<FetchOutcome>,
		graceMs: number,
		hasCache: boolean,
	): Promise<FetchOutcome | undefined> {
		if (graceMs <= 0 && hasCache) {
			return undefined;
		}

		if (graceMs <= 0 || !hasCache) {
			// 传统模式或没有缓存可用：必须拿到结果才能继续。
			return fetchPromise;
		}

		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<'timeout'>(resolve => {
			timer = setTimeout(() => resolve('timeout'), graceMs);
		});

		try {
			const result = await Promise.race([
				fetchPromise.then(outcome => ({ outcome })),
				timeout,
			]);
			return result === 'timeout' ? undefined : result.outcome;
		} finally {
			if (timer) {
				clearTimeout(timer);
			}
		}
	}

	/** 把抓取结果落到缓存与状态上。 */
	private async applyOutcome(
		key: string,
		outcome: FetchOutcome,
		cached: { content: string; cachedAt: number } | undefined,
	): Promise<ResolvedSchemaContent | undefined> {
		const now = Date.now();

		if (outcome.kind === 'modified') {
			const content = outcome.content;
			await this.cache.put(key, content, {
				requestUrl: outcome.meta.finalUrl,
				etag: outcome.meta.etag,
				lastModified: outcome.meta.lastModified,
				contentType: outcome.meta.contentType,
				validatedAt: now,
			});
			this.setStatus(key, {
				state: 'fresh',
				loading: false,
				error: undefined,
				updatedAt: now,
				cachedAt: now,
				retryable: false,
			});

			const changed = cached?.content !== content;
			this.log.info(`schema 已更新：${key}${changed ? '' : '（内容与缓存一致）'}`);
			if (changed) {
				// 只有内容真的变了才需要热刷新，避免无谓地重算所有文档。
				this.onDidUpdateEmitter.fire([key]);
			}
			return { uri: key, content, state: 'fresh' };
		}

		if (outcome.kind === 'not-modified') {
			await this.cache.markValidated(key, now);
			const content = cached?.content ?? (await this.readCache(key))?.content;
			if (content === undefined) {
				this.log.warn(`收到 304 但本地缺少缓存内容：${key}`);
				this.setStatus(key, { state: 'missing-failed', loading: false, error: '收到 304 但本地缓存缺失', retryable: true });
				return undefined;
			}
			this.setStatus(key, {
				state: 'revalidated',
				loading: false,
				error: undefined,
				cachedAt: now,
				updatedAt: now,
				retryable: false,
			});
			this.log.debug(`schema 校验通过（304）：${key}`);
			return { uri: key, content, state: 'revalidated' };
		}

		const message = outcome.error.message;
		const fallback = cached ?? (await this.readCache(key));
		if (fallback) {
			this.setStatus(key, {
				state: 'stale-failed',
				loading: false,
				error: message,
				cachedAt: fallback.cachedAt,
				retryable: true,
			});
			this.log.warn(`schema 加载失败，已退回缓存：${key} — ${message}`);
			return { uri: key, content: fallback.content, state: 'stale-failed' };
		}

		this.setStatus(key, { state: 'missing-failed', loading: false, error: message, retryable: true });
		this.log.error(`schema 加载失败且无缓存可用：${key} — ${message}`);
		return undefined;
	}

	/** 处理 vscode://、file:// 等非网络 schema，行为对齐内置扩展。 */
	/**
	 * 处理 `vscode://`、`file://` 等非网络 schema。
	 *
	 * 读取方式对齐内置 JSON 扩展：
	 * - `vscode://` 必须用 `workspace.fs.readFile`。这类 schema 由 VS Code 内部的
	 *   文件系统提供者动态生成，不是真实文件，`openTextDocument` 会抛 EntryNotFound。
	 * - 其余本地协议用 `openTextDocument`，以便拿到编辑器里的最新内容。
	 */
	private async resolveLocal(uri: string): Promise<ResolvedSchemaContent | undefined> {
		// 缓存这些一次性读失败，避免同一 URI 被反复读取。
		const cachedFailure = this.localFailures.get(uri);
		if (cachedFailure !== undefined) {
			return undefined;
		}

		try {
			const parsed = vscode.Uri.parse(uri);
			if (parsed.scheme === 'untitled') {
				this.log.warn(`无法把未命名文档当作 schema：${uri}`);
				return undefined;
			}

			if (parsed.scheme === 'vscode') {
				// vscode:// schema 由 VS Code 内部的文件系统提供者动态生成，
				// 不是真实文件，必须用 workspace.fs.readFile（openTextDocument 会抛 EntryNotFound）。
				// 且它在启动初期可能尚未注册完成，需要短暂重试，否则会在启动瞬间
				// 读到 EntryNotFound 并把这个结果一直沿用下去。
				const content = await this.readVscodeSchemaWithRetry(parsed);
				return { uri, content, state: 'fresh' };
			}

			const doc = await vscode.workspace.openTextDocument(parsed);
			return { uri, content: doc.getText(), state: 'fresh' };
		} catch (error) {
			this.log.warn(`加载本地 schema 失败：${uri} — ${String(error)}`);
			this.localFailures.set(uri, String(error));
			this.setStatus(uri, { state: 'missing-failed', loading: false, error: String(error), retryable: false });
			return undefined;
		}
	}

	/**
	 * 读取 `vscode://` schema，对「尚未注册」的情况做短暂重试。
	 *
	 * VS Code 启动初期，部分内置 schema（例如
	 * `vscode://schemas/settings/configurationDefaults`）还没被配置服务注册，
	 * 此时读取会抛 EntryNotFound；几秒后即可正常读取。
	 * 若不重试，一次时序性失败会被当作「该 schema 永远不可用」，
	 * 导致 package.json 上出现一条再也消不掉的警告。
	 */
	private async readVscodeSchemaWithRetry(parsed: vscode.Uri): Promise<string> {
		const delays = [150, 400, 800, 1500];
		let lastError: unknown;

		for (let attempt = 0; attempt <= delays.length; attempt++) {
			try {
				const data = await vscode.workspace.fs.readFile(parsed);
				if (attempt > 0) {
					this.log.debug(`vscode:// schema 第 ${attempt + 1} 次读取成功：${parsed.toString()}`);
				}
				return new TextDecoder().decode(data);
			} catch (error) {
				lastError = error;
				// 只有「不存在」值得重试（启动时序问题）；其它错误立即抛出。
				const isNotFound = /EntryNotFound|FileNotFound|Unable to read file/i.test(String(error));
				if (!isNotFound || attempt === delays.length) {
					throw error;
				}
				await new Promise(resolve => setTimeout(resolve, delays[attempt]));
			}
		}

		throw lastError;
	}

	/**
	 * 强制刷新：用户显式触发时应当等结果，不受宽限期影响。
	 * 仍带条件请求头——上游没变时 304 可避免重复下载整份 schema。
	 */
	async refresh(uris: string[]): Promise<void> {
		const remote = [...new Set(uris.map(stripFragment).filter(isRemoteUri))];
		await Promise.all(remote.map(async key => {
			const state = this.state(key);
			if (state.inFlight) {
				this.log.debug(`已有请求在途，跳过重复刷新：${key}`);
				return;
			}

			// 手动刷新同样必须走安全策略：否则「关掉下载开关」或「域名不可信」时，
			// 用户点一下刷新按钮就绕过了限制，向任意地址发请求。
			const blocking = this.checkBlocked(key);
			if (blocking) {
				const fallback = await this.readCache(key);
				this.setStatus(key, {
					state: 'blocked',
					error: blocking,
					loading: false,
					retryable: false,
					cachedAt: fallback?.cachedAt,
				});
				this.log.warn(`拒绝刷新 schema：${key} — ${blocking}`);
				return;
			}

			const entry = this.cache.get(key);
			const cached = await this.readCache(key);
			this.setStatus(key, { loading: true, error: undefined, retryable: true });

			state.inFlight = (async () => {
				const outcome = await this.fetcher.fetch(key, {
					etag: entry?.etag,
					lastModified: entry?.lastModified,
				});
				return this.applyOutcome(key, outcome, cached);
			})().finally(() => {
				state.inFlight = undefined;
			});
			await state.inFlight;
		}));
	}

	/** 缓存被删除后重置运行时状态。 */
	invalidate(uris: string[]): void {
		for (const raw of uris) {
			const uri = stripFragment(raw);
			const state = this.states.get(uri);
			if (state) {
				state.status = { uri, state: 'cached', loading: false, retryable: false };
			}
		}
		this.onDidChangeStatusEmitter.fire();
	}

	dispose(): void {
		this.states.clear();
		this.localFailures.clear();
		this.onDidUpdateEmitter.dispose();
		this.onDidChangeStatusEmitter.dispose();
	}
}
