/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import type { JsonLanguageServiceHost } from '../schema/service';
import type { SchemaContentProvider } from '../schema/provider';
import type { SchemaAssociationCollector } from '../schema/associations';
import { collectSchemaUrisForDocument, clearMatcherCache } from '../schema/associations';
import type { Logger } from '../util/logger';

/**
 * JSON 诊断协调器。
 *
 * 取代内置 JSON 扩展的「LSP 诊断」链路：由插件自己推送诊断，
 * 因此可以在任意时机（schema 后台更新完成时）重新推送，实现不关闭标签页的热刷新。
 */
export class DiagnosticsController implements vscode.Disposable {
	private readonly collection: vscode.DiagnosticCollection;
	private readonly disposables: vscode.Disposable[] = [];
	/** 记录每个文档最近一次计算的版本，避免过期结果覆盖新结果。 */
	private readonly computedVersions = new Map<string, number>();
	/** 每个文档的诊断任务链，保证同一文档的多次计算串行执行。 */
	private readonly queues = new Map<string, Promise<void>>();
	private readonly timers = new Map<string, NodeJS.Timeout>();
	/** 记录哪些 URI 已推送过诊断（文档关闭时清理）。 */
	private readonly activeUris = new Set<string>();

	constructor(
		private readonly host: JsonLanguageServiceHost,
		private readonly provider: SchemaContentProvider,
		private readonly associations: SchemaAssociationCollector,
		private readonly log: Logger,
	) {
		this.collection = vscode.languages.createDiagnosticCollection('json-schema-cache');

		this.disposables.push(
			vscode.workspace.onDidOpenTextDocument(doc => this.schedule(doc, 0)),
			vscode.workspace.onDidChangeTextDocument(event => this.schedule(event.document, 250)),
			vscode.workspace.onDidCloseTextDocument(doc => this.handleClose(doc)),
			// schema 后台更新完成 → 热刷新所有正在使用它的文档。
			this.provider.onDidUpdate(uris => this.handleSchemaUpdated(uris)),
			// schema 关联集合变化（装了新扩展、改了 json.schemas）→ 全部重算。
			this.associations.onDidChange(() => {
				clearMatcherCache();
				this.refreshAll();
			}),
			vscode.workspace.onDidChangeWorkspaceFolders(() => this.refreshAll()),
			vscode.workspace.onDidChangeConfiguration(event => {
				if (event.affectsConfiguration('json') || event.affectsConfiguration('jsonSchemaCache')) {
					clearMatcherCache();
					this.associations.invalidate();
					this.refreshAll();
				}
			}),
		);

		// 启动时处理已经打开的文档。
		for (const document of vscode.workspace.textDocuments) {
			this.schedule(document, 0);
		}
	}

	/** 判断是否为需要校验的 JSON 类文档。 */
	private isSupported(document: vscode.TextDocument): boolean {
		return document.languageId === 'json' || document.languageId === 'jsonc';
	}

	/** 计算并推送某文档的诊断。 */
	async runDocument(document: vscode.TextDocument): Promise<void> {
		if (!this.isSupported(document)) {
			return;
		}
		const uri = document.uri.toString();
		const version = document.version;
		this.activeUris.add(uri);

		// 先算出该文档涉及哪些 schema，再计算诊断。
		const [associationList, settings] = await Promise.all([
			this.associations.getAssociations(),
			this.associations.getSettings(),
		]);
		const schemaUris = collectSchemaUrisForDocument(document.getText(), uri, associationList, settings);

		// schema 解析缓存的失效由 provider 负责；这里只保证内容是最新的。
		const result = await this.host.computeDiagnostics(document, schemaUris);

		// 文档在计算期间被改动过，则丢弃这次结果（新版本会再排一次）。
		const current = vscode.workspace.textDocuments.find(d => d.uri.toString() === uri);
		if (!current || current.version !== version) {
			this.log.debug(`丢弃过期的诊断结果：${uri} (v${version})`);
			return;
		}

		const lastComputed = this.computedVersions.get(uri);
		if (lastComputed !== undefined && lastComputed > version) {
			return;
		}
		this.computedVersions.set(uri, version);

		this.collection.set(document.uri, result.diagnostics);
		this.log.debug(`推送诊断：${uri} (v${version}, ${result.diagnostics.length} 条${result.provisional ? '，初步结果' : ''})`);

		if (result.provisional) {
			// schema 仍在加载：等 provider 状态稳定后再刷一次。
			// 这里依赖 onDidUpdate；另外给一个兜底延迟，覆盖「加载失败」这种不触发 update 的情形。
			this.schedule(document, 1500);
		}
	}

	/** 防抖地安排一次诊断。 */
	private schedule(document: vscode.TextDocument, delay: number): void {
		if (!this.isSupported(document)) {
			return;
		}
		const uri = document.uri.toString();
		const existing = this.timers.get(uri);
		if (existing) {
			clearTimeout(existing);
		}
		if (delay <= 0) {
			void this.enqueue(document);
			return;
		}
		this.timers.set(uri, setTimeout(() => {
			this.timers.delete(uri);
			void this.enqueue(document);
		}, delay));
	}

	/** 串行化同一文档的诊断任务，避免并发覆盖。 */
	private enqueue(document: vscode.TextDocument): Promise<void> {
		const uri = document.uri.toString();
		const previous = this.queues.get(uri) ?? Promise.resolve();
		const next = previous
			.then(() => this.runDocument(document))
			.catch(error => {
				this.log.error(`计算诊断失败：${uri} — ${String(error)}`);
			})
			.finally(() => {
				if (this.queues.get(uri) === next) {
					this.queues.delete(uri);
				}
			});
		this.queues.set(uri, next);
		return next;
	}

	/** schema 内容更新后，热刷新所有使用该 schema 的文档。 */
	private handleSchemaUpdated(uris: string[]): void {
		if (uris.length === 0) {
			return;
		}
		this.log.info(`schema 内容更新，热刷新相关文档：${uris.join(', ')}`);
		for (const uri of uris) {
			this.host.resetSchema(uri);
		}

		const updated = new Set(uris.map(stripFragment));
		for (const document of vscode.workspace.textDocuments) {
			if (!this.isSupported(document)) {
				continue;
			}
			const documentUri = document.uri.toString();
			const schemas = this.host.getDocumentSchemas(documentUri);
			if (schemas.some(s => updated.has(stripFragment(s)))) {
				// 不延迟：用户已打开文档，尽快给出正确诊断。
				void this.enqueue(document);
			}
		}
	}

	/** 重新计算全部已打开文档。 */
	refreshAll(): void {
		for (const document of vscode.workspace.textDocuments) {
			if (this.isSupported(document)) {
				void this.enqueue(document);
			}
		}
	}

	/** 重新计算使用指定 schema 的文档。 */
	refreshUsing(uris: string[]): void {
		const target = new Set(uris.map(stripFragment));
		for (const document of vscode.workspace.textDocuments) {
			if (!this.isSupported(document)) {
				continue;
			}
			const schemas = this.host.getDocumentSchemas(document.uri.toString());
			if (schemas.some(s => target.has(stripFragment(s)))) {
				void this.enqueue(document);
			}
		}
	}

	/** 某文档当前涉及的 schema URI 列表。 */
	getDocumentSchemas(documentUri: string): string[] {
		return this.host.getDocumentSchemas(documentUri);
	}

	private handleClose(document: vscode.TextDocument): void {
		const uri = document.uri.toString();
		const timer = this.timers.get(uri);
		if (timer) {
			clearTimeout(timer);
			this.timers.delete(uri);
		}
		this.collection.delete(document.uri);
		this.computedVersions.delete(uri);
		this.queues.delete(uri);
		this.activeUris.delete(uri);
		this.host.forgetDocument(uri);
	}

	dispose(): void {
		for (const timer of this.timers.values()) {
			clearTimeout(timer);
		}
		this.timers.clear();
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
		this.collection.dispose();
	}
}

function stripFragment(uri: string): string {
	const index = uri.indexOf('#');
	return index === -1 ? uri : uri.substring(0, index);
}
