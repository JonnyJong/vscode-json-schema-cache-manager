/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { sha256Hex } from '../util/hash';
import type { Logger } from '../util/logger';

/** 单条缓存记录的持久化结构。索引文件与内存副本共用。 */
export interface CacheEntry {
	/** 原始 schema URI（不含 fragment），作为主键。 */
	uri: string;
	/** 实际发起请求的 URL（可能因为重定向而与 uri 不同）。 */
	requestUrl: string;
	/** 缓存文件名（相对 cacheDir）。 */
	fileName: string;
	/** 内容字节数。 */
	size: number;
	/** 首次写入时间。 */
	createdAt: number;
	/** 最近一次成功校验/更新的时间。用于 TTL 判定。 */
	validatedAt: number;
	/** HTTP ETag（可能为空）。 */
	etag?: string;
	/** HTTP Last-Modified（可能为空）。 */
	lastModified?: string;
	/** Content-Type，便于诊断。 */
	contentType?: string;
	/** 最近一次命中的时间戳（仅内存，用于清理策略与展示）。 */
	lastAccessedAt?: number;
}

interface CacheIndex {
	version: 1;
	entries: Record<string, CacheEntry>;
}

const INDEX_FILE = 'index.json';
const CONTENT_DIR = 'schemas';
const INDEX_VERSION = 1;

/**
 * 磁盘缓存。
 *
 * 设计要点：
 * - 内容与索引分离：schema 正文按 `sha256(uri).json` 存盘，索引只存元数据，
 *   这样即使索引损坏也能通过重新校验恢复，而不会牵动正文。
 * - 原子写入：先写临时文件再 rename，避免 VS Code 崩溃时留下半截 JSON，
 *   半截 JSON 在下次启动会导致 schema 解析失败。
 * - 索引常驻内存，写盘做串行化，避免并发请求互相覆盖。
 */
export class SchemaCache implements vscode.Disposable {
	private readonly contentDir: string;
	private readonly indexPath: string;
	private entries = new Map<string, CacheEntry>();
	private loaded = false;
	private writeQueue: Promise<void> = Promise.resolve();
	private readonly onDidChangeEmitter = new vscode.EventEmitter<string[]>();
	/** 当某条缓存被写入/更新/删除时触发，携带受影响的 URI 列表。 */
	readonly onDidChange = this.onDidChangeEmitter.event;

	constructor(
		private readonly storageUri: vscode.Uri,
		private readonly log: Logger,
	) {
		this.contentDir = path.join(storageUri.fsPath, CONTENT_DIR);
		this.indexPath = path.join(storageUri.fsPath, INDEX_FILE);
	}

	async initialize(): Promise<void> {
		if (this.loaded) {
			return;
		}
		this.loaded = true;
		await fs.mkdir(this.contentDir, { recursive: true });

		try {
			const raw = await fs.readFile(this.indexPath, 'utf8');
			const parsed = JSON.parse(raw) as CacheIndex;
			if (parsed?.version === INDEX_VERSION && parsed.entries) {
				for (const [uri, entry] of Object.entries(parsed.entries)) {
					if (this.isValidEntry(entry)) {
						this.entries.set(uri, entry);
					}
				}
				this.log.info(`缓存索引已加载：${this.entries.size} 条记录`);
			} else {
				this.log.warn('缓存索引版本不匹配，将重建索引');
				this.entries.clear();
			}
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			if (code === 'ENOENT') {
				this.log.info('未发现已有缓存索引，从空缓存开始');
			} else {
				this.log.warn(`读取缓存索引失败，将重建：${String(error)}`);
			}
			this.entries.clear();
		}

		// 索引只是元数据，正文缺失的记录应被丢弃，否则会命中一个不存在的内容。
		await this.pruneMissingFiles();
	}

	private isValidEntry(entry: unknown): entry is CacheEntry {
		if (!entry || typeof entry !== 'object') {
			return false;
		}
		const e = entry as Partial<CacheEntry>;
		return typeof e.uri === 'string'
			&& typeof e.requestUrl === 'string'
			&& typeof e.fileName === 'string'
			&& typeof e.size === 'number'
			&& typeof e.createdAt === 'number'
			&& typeof e.validatedAt === 'number';
	}

	private async pruneMissingFiles(): Promise<void> {
		let removed = 0;
		for (const [uri, entry] of [...this.entries]) {
			try {
				await fs.access(path.join(this.contentDir, entry.fileName));
			} catch {
				this.entries.delete(uri);
				removed++;
			}
		}
		if (removed > 0) {
			this.log.warn(`清理了 ${removed} 条内容文件缺失的缓存记录`);
			await this.persist();
		}
	}

	private contentPath(entry: CacheEntry): string {
		return path.join(this.contentDir, entry.fileName);
	}

	get(uri: string): CacheEntry | undefined {
		return this.entries.get(uri);
	}

	getAll(): CacheEntry[] {
		return [...this.entries.values()];
	}

	get size(): number {
		return this.entries.size;
	}

	has(uri: string): boolean {
		return this.entries.has(uri);
	}

	/** 记录一次缓存命中，用于展示「最近使用」。仅内存，不触发写盘。 */
	touch(uri: string): void {
		const entry = this.entries.get(uri);
		if (entry) {
			entry.lastAccessedAt = Date.now();
		}
	}

	/** 判断缓存是否在有效期内。TTL <= 0 视为永不过期。 */
	isFresh(uri: string, ttlMs: number, now = Date.now()): boolean {
		const entry = this.entries.get(uri);
		if (!entry) {
			return false;
		}
		if (ttlMs <= 0) {
			return true;
		}
		return now - entry.validatedAt < ttlMs;
	}

	/** 读取缓存的正文；文件缺失时顺手清掉元数据。 */
	async read(uri: string): Promise<string | undefined> {
		const entry = this.entries.get(uri);
		if (!entry) {
			return undefined;
		}
		try {
			const content = await fs.readFile(this.contentPath(entry), 'utf8');
			entry.lastAccessedAt = Date.now();
			return content;
		} catch (error) {
			this.log.warn(`读取缓存正文失败，移除该记录：${uri} (${String(error)})`);
			await this.delete(uri, { silent: true });
			return undefined;
		}
	}

	/**
	 * 写入或更新一条缓存。
	 *
	 * `validatedAt` 与 `createdAt` 分开传入，是因为 304 场景下内容没变、
	 * 只应刷新校验时间，而不应把「这个 schema 建立了多久」也一起重置。
	 */
	async put(
		uri: string,
		content: string,
		meta: {
			requestUrl: string;
			etag?: string;
			lastModified?: string;
			contentType?: string;
			validatedAt?: number;
		},
	): Promise<CacheEntry> {
		await fs.mkdir(this.contentDir, { recursive: true });
		const fileName = `${sha256Hex(uri)}.json`;
		const target = path.join(this.contentDir, fileName);
		const now = Date.now();
		const existing = this.entries.get(uri);

		// 原子写：同目录临时文件 + rename，保证读到的永远是完整内容。
		const tempPath = `${target}.${process.pid}.${now}.tmp`;
		await fs.writeFile(tempPath, content, 'utf8');
		await fs.rename(tempPath, target);

		const entry: CacheEntry = {
			uri,
			requestUrl: meta.requestUrl,
			fileName,
			size: Buffer.byteLength(content, 'utf8'),
			createdAt: existing?.createdAt ?? now,
			validatedAt: meta.validatedAt ?? now,
			etag: meta.etag,
			lastModified: meta.lastModified,
			contentType: meta.contentType,
			lastAccessedAt: now,
		};
		this.entries.set(uri, entry);
		await this.persist();
		this.onDidChangeEmitter.fire([uri]);
		return entry;
	}

	/** 只刷新校验时间（304 Not Modified 场景）。 */
	async markValidated(uri: string, validatedAt = Date.now()): Promise<void> {
		const entry = this.entries.get(uri);
		if (!entry) {
			return;
		}
		entry.validatedAt = validatedAt;
		await this.persist();
	}

	async delete(uri: string, options: { silent?: boolean } = {}): Promise<boolean> {
		const entry = this.entries.get(uri);
		if (!entry) {
			return false;
		}
		this.entries.delete(uri);
		try {
			await fs.rm(this.contentPath(entry), { force: true });
		} catch (error) {
			this.log.warn(`删除缓存正文失败：${uri} (${String(error)})`);
		}
		await this.persist();
		if (!options.silent) {
			this.onDidChangeEmitter.fire([uri]);
		}
		return true;
	}

	/** 清空全部缓存，返回被清掉的 URI 列表。 */
	async clear(): Promise<string[]> {
		const uris = [...this.entries.keys()];
		for (const entry of this.entries.values()) {
			try {
				await fs.rm(this.contentPath(entry), { force: true });
			} catch {
				// 单个文件删不掉不影响整体清空。
			}
		}
		this.entries.clear();
		await this.persist();
		this.onDidChangeEmitter.fire(uris);
		return uris;
	}

	/** 串行化索引写盘，避免并发写互相覆盖。 */
	private persist(): Promise<void> {
		this.writeQueue = this.writeQueue.then(async () => {
			const index: CacheIndex = {
				version: INDEX_VERSION,
				entries: Object.fromEntries(this.entries),
			};
			const tempPath = `${this.indexPath}.${process.pid}.tmp`;
			try {
				await fs.mkdir(path.dirname(this.indexPath), { recursive: true });
				await fs.writeFile(tempPath, JSON.stringify(index, null, '\t'), 'utf8');
				await fs.rename(tempPath, this.indexPath);
			} catch (error) {
				this.log.error(`写入缓存索引失败：${String(error)}`);
			}
		});
		return this.writeQueue;
	}

	async dispose(): Promise<void> {
		this.onDidChangeEmitter.dispose();
		await this.writeQueue;
	}
}
