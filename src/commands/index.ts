/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import type { SchemaCache } from '../cache/store';
import type { SchemaContentProvider } from '../schema/provider';
import type { SchemaAssociationCollector } from '../schema/associations';
import { collectSchemaUrisForDocument } from '../schema/associations';
import type { DiagnosticsController } from '../ui/diagnostics';
import { shortenUri } from '../ui/statusBar';
import type { Logger } from '../util/logger';
import { formatBytes, formatDuration } from '../util/hash';

interface CommandDeps {
	cache: SchemaCache;
	provider: SchemaContentProvider;
	associations: SchemaAssociationCollector;
	diagnostics: DiagnosticsController;
	log: Logger;
}

const STATE_LABELS: Record<string, string> = {
	'fresh': '已更新',
	'revalidated': '已是最新',
	'cached': '缓存',
	'stale-serving': '使用缓存中',
	'stale-failed': '失败 · 用缓存',
	'missing-failed': '失败 · 无缓存',
	'blocked': '已被策略阻止',
};

/** 一个 QuickPick 项代表一条缓存记录。 */
interface CachePickItem extends vscode.QuickPickItem {
	uri: string;
}

/**
 * 注册全部命令。
 *
 * 命令设计对齐你的要求：
 * - 清空缓存、全部刷新
 * - 清理指定缓存 / 刷新指定缓存（多选 QuickPick）
 * - 输出所有缓存状态和信息到输出面板
 */
export function registerCommands(context: vscode.ExtensionContext, deps: CommandDeps): void {
	const { cache, provider, diagnostics, log } = deps;

	const refreshOne = async (uri: string): Promise<void> => {
		await provider.refresh([uri]);
		diagnostics.refreshUsing([uri]);
	};

	context.subscriptions.push(
		vscode.commands.registerCommand('jsonSchemaCache.refreshOne', async (uri: string) => {
			if (typeof uri !== 'string') {
				return;
			}
			log.info(`手动刷新 schema：${uri}`);
			await refreshOne(uri);
		}),

		vscode.commands.registerCommand('jsonSchemaCache.refreshAll', async () => {
			const uris = await collectActiveSchemaUris(deps);
			if (uris.length === 0) {
				void vscode.window.showInformationMessage('当前文件没有关联任何 JSON Schema。');
				return;
			}
			log.info(`手动刷新当前文件涉及的全部 schema：${uris.join(', ')}`);
			await vscode.window.withProgress({
				location: vscode.ProgressLocation.Window,
				title: '正在刷新 JSON Schema',
			}, async () => {
				await provider.refresh(uris);
				diagnostics.refreshUsing(uris);
			});
		}),

		vscode.commands.registerCommand('jsonSchemaCache.clearCache', async () => {
			const count = cache.size;
			if (count === 0) {
				void vscode.window.showInformationMessage('JSON Schema 缓存已经是空的。');
				return;
			}
			const answer = await vscode.window.showWarningMessage(
				`确定清空全部 ${count} 条 JSON Schema 缓存吗？离线时将无法继续校验。`,
				{ modal: true },
				'清空',
			);
			if (answer !== '清空') {
				return;
			}
			const cleared = await clearAllCache(deps);
			void vscode.window.showInformationMessage(`已清空 ${cleared} 条 JSON Schema 缓存。`);
		}),

		// 清空的内部实现：跳过确认对话框，供命令与自动化测试共用。
		// 对外仍然通过 `clearCache` 暴露（带确认），避免误触。
		vscode.commands.registerCommand('jsonSchemaCache._clearCacheNoConfirm', async () => {
			await clearAllCache(deps);
		}),

		vscode.commands.registerCommand('jsonSchemaCache.deleteCache', async () => {
			const entries = cache.getAll();
			if (entries.length === 0) {
				void vscode.window.showInformationMessage('当前没有任何 JSON Schema 缓存。');
				return;
			}
			const picks = await pickCaches(entries, provider, {
				title: '选择要清理的 Schema 缓存',
				placeHolder: '勾选后按回车清理（可多选）',
			});
			if (!picks || picks.length === 0) {
				return;
			}
			const answer = await vscode.window.showWarningMessage(
				`确定清理选中的 ${picks.length} 条缓存吗？`,
				{ modal: true },
				'清理',
			);
			if (answer !== '清理') {
				return;
			}
			for (const uri of picks) {
				await cache.delete(uri);
			}
			provider.invalidate(picks);
			diagnostics.refreshUsing(picks);
			log.info(`已清理缓存：${picks.join(', ')}`);
			void vscode.window.showInformationMessage(`已清理 ${picks.length} 条 JSON Schema 缓存。`);
		}),

		vscode.commands.registerCommand('jsonSchemaCache.refreshCache', async () => {
			const entries = cache.getAll();
			if (entries.length === 0) {
				void vscode.window.showInformationMessage('当前没有任何 JSON Schema 缓存可供刷新。');
				return;
			}
			const picks = await pickCaches(entries, provider, {
				title: '选择要刷新的 Schema 缓存',
				placeHolder: '勾选后按回车刷新（可多选）',
			});
			if (!picks || picks.length === 0) {
				return;
			}
			await vscode.window.withProgress({
				location: vscode.ProgressLocation.Window,
				title: `正在刷新 ${picks.length} 个 JSON Schema`,
			}, async () => {
				await provider.refresh(picks);
				diagnostics.refreshUsing(picks);
			});
		}),

		vscode.commands.registerCommand('jsonSchemaCache.showDetails', async () => {
			await showCacheReport(deps);
		}),

		vscode.commands.registerCommand('jsonSchemaCache.showOutput', () => {
			log.show();
		}),

		// 返回缓存条目数。供自动化测试断言前置条件（例如「确实处于无缓存状态」）。
		vscode.commands.registerCommand('jsonSchemaCache._getCacheCount', () => cache.size),

		// 返回当前所有已缓存的 schema URI，供测试断言某条 URL 是否入缓存。
		vscode.commands.registerCommand('jsonSchemaCache._getCachedUris', () =>
			cache.getAll().map(entry => entry.uri)),
	);
}

/** 当前活动文档涉及的 schema URI。 */
/**
 * 当前活动文档涉及的 schema URI。
 *
 * 这里实时计算而不是复用 `diagnostics` 里缓存的集合：
 * 后者要等第一次诊断跑完才有值，若用户在打开文件后立刻点「全部刷新」，
 * 会拿到空数组导致命令静默无效。
 */
async function collectActiveSchemaUris(deps: CommandDeps): Promise<string[]> {
	const document = vscode.window.activeTextEditor?.document;
	if (!document) {
		return [];
	}
	const [associationList, settings] = await Promise.all([
		deps.associations.getAssociations(),
		deps.associations.getSettings(),
	]);
	return collectSchemaUrisForDocument(
		document.getText(),
		document.uri.toString(),
		associationList,
		settings,
	);
}

/** 清空全部缓存（不含确认对话框，由调用方决定是否询问）。 */
async function clearAllCache(deps: CommandDeps): Promise<number> {
	const { cache, provider, diagnostics, log } = deps;
	const cleared = await cache.clear();
	provider.invalidate(cleared);
	diagnostics.refreshAll();
	log.info(`已清空缓存，共 ${cleared.length} 条`);
	return cleared.length;
}

async function pickCaches(
	entries: ReturnType<SchemaCache['getAll']>,
	provider: SchemaContentProvider,
	options: { title: string; placeHolder: string },
): Promise<string[] | undefined> {
	const items: CachePickItem[] = entries
		.sort((a, b) => a.uri.localeCompare(b.uri))
		.map(entry => {
			const status = provider.getStatus(entry.uri);
			const age = formatDuration(Date.now() - entry.validatedAt);
			return {
				label: shortenUri(entry.uri),
				description: `${STATE_LABELS[status.state] ?? status.state} · ${age}前校验 · ${formatBytes(entry.size)}`,
				detail: entry.uri,
				uri: entry.uri,
			};
		});

	const quickPick = vscode.window.createQuickPick<CachePickItem>();
	quickPick.title = options.title;
	quickPick.placeholder = options.placeHolder;
	quickPick.canSelectMany = true;
	quickPick.items = items;

	return new Promise<string[] | undefined>(resolve => {
		let accepted = false;
		quickPick.onDidAccept(() => {
			accepted = true;
			resolve(quickPick.selectedItems.map(item => item.uri));
			quickPick.hide();
		});
		quickPick.onDidHide(() => {
			if (!accepted) {
				resolve(undefined);
			}
			quickPick.dispose();
		});
		quickPick.show();
	});
}

/** 把所有缓存状态与信息输出到输出面板。 */
async function showCacheReport(deps: CommandDeps): Promise<void> {
	const { cache, provider, associations, log } = deps;
	log.show();

	const entries = cache.getAll().sort((a, b) => a.uri.localeCompare(b.uri));
	const separator = '─'.repeat(60);

	log.info(separator);
	log.info(`JSON Schema 缓存报告 · ${new Date().toLocaleString()}`);
	log.info(`缓存条目数：${entries.length}`);

	if (entries.length === 0) {
		log.info('（缓存为空）');
		log.info(separator);
		return;
	}

	const totalSize = entries.reduce((sum, entry) => sum + entry.size, 0);
	log.info(`占用空间：${formatBytes(totalSize)}`);

	const [associationList, settings] = await Promise.all([
		associations.getAssociations(),
		associations.getSettings(),
	]);
	log.info(`关联规则：扩展贡献 ${associationList.length} 条，用户设置 ${settings.length} 条`);
	log.info(separator);

	for (const entry of entries) {
		const status = provider.getStatus(entry.uri);
		log.info(`URI       : ${entry.uri}`);
		if (entry.requestUrl !== entry.uri) {
			log.info(`请求地址  : ${entry.requestUrl}`);
		}
		log.info(`状态      : ${STATE_LABELS[status.state] ?? status.state}${status.loading ? '（请求中）' : ''}`);
		log.info(`大小      : ${formatBytes(entry.size)}`);
		log.info(`写入时间  : ${new Date(entry.createdAt).toLocaleString()}`);
		log.info(`校验时间  : ${new Date(entry.validatedAt).toLocaleString()}（${formatDuration(Date.now() - entry.validatedAt)}前）`);
		if (entry.etag) {
			log.info(`ETag      : ${entry.etag}`);
		}
		if (entry.lastModified) {
			log.info(`Last-Modified: ${entry.lastModified}`);
		}
		if (entry.contentType) {
			log.info(`Content-Type : ${entry.contentType}`);
		}
		if (status.error) {
			log.info(`错误      : ${status.error}`);
		}
		log.info(separator);
	}
}
