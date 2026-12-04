/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { Logger } from './util/logger';
import { resolveConfig, affectsCacheConfig } from './util/config';
import { SchemaCache } from './cache/store';
import { SchemaFetcher } from './fetch/http';
import { SchemaContentProvider } from './schema/provider';
import { SchemaAssociationCollector } from './schema/associations';
import { JsonLanguageServiceHost } from './schema/service';
import { DiagnosticsController } from './ui/diagnostics';
import { StatusBar } from './ui/statusBar';
import { registerCommands } from './commands/index';

let runtime: { dispose(): Promise<void> } | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
	const log = new Logger('JSON Schema 缓存');
	context.subscriptions.push(log);

	let config = resolveConfig();

	const cache = new SchemaCache(context.globalStorageUri, log);
	await cache.initialize();

	const fetcher = new SchemaFetcher(config, log);
	const provider = new SchemaContentProvider(cache, fetcher, config, log);
	const associations = new SchemaAssociationCollector(log);
	const host = new JsonLanguageServiceHost(provider, associations, log);
	const diagnostics = new DiagnosticsController(host, provider, associations, log);
	const statusBar = new StatusBar(provider, associations, host, log);

	context.subscriptions.push(cache, provider, associations, host, diagnostics, statusBar);

	registerCommands(context, { cache, provider, associations, diagnostics, log });

	// 配置变更：刷新配置快照并让新参数立即生效，无需重载窗口。
	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
		if (!affectsCacheConfig(event)) {
			return;
		}
		config = resolveConfig();
		provider.updateConfig(config);
		log.info(`配置已更新：TTL=${config.cacheTtlMs === 0 ? '永不' : `${config.cacheTtlMs / 3600000}小时`}，宽限期=${config.gracePeriodMs}ms，重试=${config.maxRetries}`);
	}));

	// 工作区信任状态变化会影响下载策略。
	context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => {
		diagnostics.refreshAll();
	}));

	await warnIfBuiltinValidationStillEnabled(log);

	log.info('JSON Schema 缓存已启动');
	log.info(`缓存目录：${context.globalStorageUri.fsPath}`);
	log.info(`缓存条目：${cache.size}`);
	log.info(`宽限期：${config.gracePeriodMs}ms；有效期：${config.cacheTtlMs === 0 ? '永不过期' : `${config.cacheTtlMs / 3600000} 小时`}`);

	runtime = {
		async dispose() {
			await cache.dispose();
		},
	};
}

/**
 * 本扩展通过 `configurationDefaults` 把 `json.validate.enable` 默认为 false，
 * 从而接管诊断、避免与内置 JSON 扩展重复报警。
 *
 * 但若用户曾在设置里显式把它设为 true，默认值就失效了，此时会出现两套诊断。
 * 这种情况无法在代码里强行压制（尊重用户设置），因此明确提示而不是静默重复。
 */
async function warnIfBuiltinValidationStillEnabled(log: Logger): Promise<void> {
	const inspect = vscode.workspace.getConfiguration('json').inspect<boolean>('validate.enable');
	const explicitlyEnabled = inspect?.globalValue === true
		|| inspect?.workspaceValue === true
		|| inspect?.workspaceFolderValue === true;

	if (!explicitlyEnabled) {
		return;
	}

	log.warn('检测到 json.validate.enable 被显式设为 true，内置 JSON 扩展的诊断会与本扩展重复。');
	const action = await vscode.window.showWarningMessage(
		'JSON Schema 缓存已接管 JSON 校验，但设置中显式启用了 json.validate.enable，会出现重复报错。',
		'关闭内置校验',
		'忽略',
	);
	if (action === '关闭内置校验') {
		await vscode.workspace.getConfiguration('json').update('validate.enable', false, vscode.ConfigurationTarget.Global);
	}
}

export async function deactivate(): Promise<void> {
	await runtime?.dispose();
	runtime = undefined;
}
