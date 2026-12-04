/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import type { SchemaContentProvider, SchemaStatus } from '../schema/provider';
import type { SchemaAssociationCollector } from '../schema/associations';
import { collectSchemaUrisForDocument } from '../schema/associations';
import type { JsonLanguageServiceHost } from '../schema/service';
import { formatDuration } from '../util/hash';
import type { Logger } from '../util/logger';

/** 状态栏聚合出的四种整体状态。 */
type OverallState =
	/** 全部最新（本次网络结果或 304 校验通过）。 */
	| 'up-to-date'
	/** 有请求正在进行。 */
	| 'updating'
	/** 有失败，但都有缓存兜底，功能不受影响。 */
	| 'degraded'
	/** 有失败且缺缓存，schema 实际不可用。 */
	| 'unavailable';

const ICONS: Record<OverallState, string> = {
	// 全部使用内置 codicon，且不设置颜色，保持与 VS Code 原生状态栏一致的无色风格。
	'up-to-date': '$(check)',
	'updating': '$(sync~spin)',
	'degraded': '$(warning)',
	'unavailable': '$(error)',
};

const LABELS: Record<OverallState, string> = {
	'up-to-date': 'Schema 已是最新',
	'updating': '正在更新 Schema',
	'degraded': 'Schema 加载失败（使用缓存）',
	'unavailable': 'Schema 不可用',
};

const STATE_DESCRIPTIONS: Record<SchemaStatus['state'], string> = {
	'fresh': '已更新',
	'revalidated': '已是最新',
	'cached': '缓存',
	'stale-serving': '使用缓存中',
	'stale-failed': '失败 · 用缓存',
	'missing-failed': '失败 · 无缓存',
	'blocked': '已被策略阻止',
};

const STATE_ICONS: Record<SchemaStatus['state'], string> = {
	'fresh': '$(check)',
	'revalidated': '$(check)',
	'cached': '$(database)',
	'stale-serving': '$(cloud)',
	'stale-failed': '$(warning)',
	'missing-failed': '$(error)',
	'blocked': '$(shield)',
};

/**
 * 状态栏项。
 *
 * 只在当前文档确实需要 schema 时出现（`jsonSchemaCache.statusBar.enable` 可关），
 * 悬停展示该文档涉及的全部 schema 及其状态，每行右侧有刷新按钮，底部有「全部刷新」。
 */
export class StatusBar implements vscode.Disposable {
	private readonly item: vscode.StatusBarItem;
	private readonly disposables: vscode.Disposable[] = [];
	private currentDocumentUri: string | undefined;
	private refreshTimer: NodeJS.Timeout | undefined;

	constructor(
		private readonly provider: SchemaContentProvider,
		private readonly associations: SchemaAssociationCollector,
		private readonly host: JsonLanguageServiceHost,
		private readonly log: Logger,
	) {
		this.item = vscode.window.createStatusBarItem('jsonSchemaCache.status', vscode.StatusBarAlignment.Right, 50);
		this.item.name = 'JSON Schema 缓存';
		this.item.command = 'jsonSchemaCache.showDetails';

		this.disposables.push(
			this.item,
			vscode.window.onDidChangeActiveTextEditor(() => this.update()),
			// 文档保存/内容变化都可能改变 $schema，需要重新评估。
			vscode.workspace.onDidSaveTextDocument(doc => {
				if (doc.uri.toString() === this.currentDocumentUri) {
					this.scheduleUpdate();
				}
			}),
			vscode.workspace.onDidChangeTextDocument(event => {
				if (event.document.uri.toString() === this.currentDocumentUri) {
					this.scheduleUpdate();
				}
			}),
			this.provider.onDidChangeStatus(() => this.scheduleUpdate()),
			this.associations.onDidChange(() => this.update()),
		);

		this.update();
	}

	private scheduleUpdate(): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
		}
		// 状态变化可能成批到来（多个 schema 同时落定），合并成一次渲染。
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			this.update();
		}, 120);
	}

	/** 当前活动文档涉及的所有 schema 状态。 */
	private async resolveCurrent(): Promise<{ document: vscode.TextDocument; statuses: SchemaStatus[] } | undefined> {
		const document = vscode.window.activeTextEditor?.document;
		if (!document || (document.languageId !== 'json' && document.languageId !== 'jsonc')) {
			return undefined;
		}
		const uri = document.uri.toString();
		this.currentDocumentUri = uri;

		const [associationList, settings] = await Promise.all([
			this.associations.getAssociations(),
			this.associations.getSettings(),
		]);
		const uris = collectSchemaUrisForDocument(document.getText(), uri, associationList, settings);
		if (uris.length === 0) {
			return undefined;
		}
		return { document, statuses: this.provider.getStatuses(uris) };
	}

	private computeOverall(statuses: SchemaStatus[]): OverallState {
		if (statuses.some(s => s.state === 'missing-failed')) {
			return 'unavailable';
		}
		if (statuses.some(s => s.loading)) {
			return 'updating';
		}
		if (statuses.some(s => s.state === 'stale-failed' || s.state === 'blocked')) {
			return 'degraded';
		}
		if (statuses.some(s => s.state === 'cached' || s.state === 'stale-serving')) {
			// 有缓存但尚未确认是否最新，视为「更新中」更符合直觉；
			// 若完全没有在途请求（例如宽限期为 0 的快速返回），归为可用。
			return statuses.some(s => s.loading) ? 'updating' : 'up-to-date';
		}
		return 'up-to-date';
	}

	async update(): Promise<void> {
		const enabled = vscode.workspace.getConfiguration('jsonSchemaCache').get<boolean>('statusBar.enable', true);
		if (!enabled) {
			this.item.hide();
			return;
		}

		const current = await this.resolveCurrent();
		if (!current) {
			this.currentDocumentUri = undefined;
			this.item.hide();
			return;
		}

		const { document, statuses } = current;
		const overall = this.computeOverall(statuses);
		this.item.text = `${ICONS[overall]} JSON Schema`;
		this.item.tooltip = this.buildTooltip(document, statuses, overall);
		this.item.show();
	}

	private buildTooltip(
		document: vscode.TextDocument,
		statuses: SchemaStatus[],
		overall: OverallState,
	): vscode.MarkdownString {
		const markdown = new vscode.MarkdownString(undefined, true);
		// 命令链接必须显式信任，否则 `command:` 不会被渲染成可点击链接。
		markdown.isTrusted = true;
		markdown.supportThemeIcons = true;

		markdown.appendMarkdown(`**JSON Schema（${LABELS[overall]}）**\n\n`);

		for (const status of statuses) {
			const icon = STATE_ICONS[status.state];
			const description = STATE_DESCRIPTIONS[status.state];
			const freshness = this.describeFreshness(status);
			const refresh = `[$(refresh)](command:jsonSchemaCache.refreshOne?${encodeURIComponent(JSON.stringify([status.uri]))} "刷新此 schema")`;

			markdown.appendMarkdown(`${icon} \`${shortenUri(status.uri)}\` — ${description}`);
			if (freshness) {
				markdown.appendMarkdown(` · ${freshness}`);
			}
			markdown.appendMarkdown(` ${refresh}\n\n`);

			if (status.error) {
				markdown.appendMarkdown(`　　_${escapeMarkdown(status.error)}_\n\n`);
			}
		}

		markdown.appendMarkdown('---\n\n');
		markdown.appendMarkdown(
			`[$(refresh) 全部刷新](command:jsonSchemaCache.refreshAll "重新拉取此文档涉及的所有 schema")　`
			+ `[$(trash) 清空缓存](command:jsonSchemaCache.clearCache "删除全部已缓存的 schema")\n`,
		);

		markdown.appendMarkdown(`\n_文件：\`${escapeMarkdown(shortenUri(document.uri.toString()))}\`_`);
		return markdown;
	}

	private describeFreshness(status: SchemaStatus): string | undefined {
		const reference = status.state === 'fresh' ? status.updatedAt : status.cachedAt;
		if (!reference) {
			return undefined;
		}
		return `${formatDuration(Date.now() - reference)}前`;
	}

	dispose(): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
		}
		for (const disposable of this.disposables) {
			disposable.dispose();
		}
	}
}

/** 把长 URL 缩成 `host/…/file.json` 形式，避免 tooltip 过宽。 */
export function shortenUri(uri: string): string {
	try {
		const url = new URL(uri);
		const segments = url.pathname.split('/').filter(Boolean);
		const tail = segments.length > 0 ? segments[segments.length - 1] : '';
		const mid = segments.length > 2 ? '/…/' : '/';
		return `${url.host}${mid}${tail}`;
	} catch {
		return uri;
	}
}

function escapeMarkdown(text: string): string {
	return text.replace(/[\\`*_{}[\]()#+\-.!|]/g, '\\$&');
}
