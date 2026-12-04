/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

const SECTION = 'jsonSchemaCache';

/**
 * 扩展的运行期配置快照。所有值都来自 `jsonSchemaCache.*` 设置，
 * 安全相关的开关（是否允许下载、可信域名）直接复用内置 JSON 扩展的设置，
 * 不再另起一套，避免出现「一个开关允许、另一个开关拒绝」的分裂状态。
 */
export interface ResolvedConfig {
	/** 缓存有效期（毫秒）。0 表示永不过期，只要写盘就一直可用。 */
	cacheTtlMs: number;
	/** 宽限期（毫秒）。0 表示立即返回缓存、响应抵达后再处理。 */
	gracePeriodMs: number;
	/** 失败后的最大重试次数（不含首次请求）。 */
	maxRetries: number;
	/** 首次重试的退避间隔（毫秒）。 */
	retryInitialDelayMs: number;
	/** 退避倍数。 */
	retryBackoffFactor: number;
	/** 退避间隔上限（毫秒）。 */
	retryMaxDelayMs: number;
	/** 单次 HTTP 请求超时（毫秒）。 */
	requestTimeoutMs: number;
	/** 是否输出详细请求日志。 */
	logRequests: boolean;
	/**
	 * 本扩展是否启用校验。
	 *
	 * 刻意**不**复用 `json.validate.enable`：那个开关已被 `configurationDefaults`
	 * 默认关掉（用于压制内置 JSON 扩展），若本扩展也读它，就会把自己一起关掉。
	 */
	validateEnabled: boolean;
	/** 内置设置：是否允许下载远程 schema。 */
	downloadEnabled: boolean;
	/** 内置设置：可信域名表。 */
	trustedDomains: Record<string, boolean>;
}

function readNumber(config: vscode.WorkspaceConfiguration, key: string, fallback: number, min = 0): number {
	const value = config.get<number>(key);
	if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
		return fallback;
	}
	return value;
}

export function resolveConfig(): ResolvedConfig {
	const config = vscode.workspace.getConfiguration(SECTION);
	const jsonConfig = vscode.workspace.getConfiguration('json');

	// 有效期以「小时」为单位暴露给用户，便于设置成很大的值（例如 8760 = 一年）。
	const ttlHours = readNumber(config, 'cacheTtlHours', 720);

	return {
		cacheTtlMs: ttlHours === 0 ? 0 : ttlHours * 60 * 60 * 1000,
		gracePeriodMs: readNumber(config, 'gracePeriodMs', 1000),
		maxRetries: Math.floor(readNumber(config, 'maxRetries', 3)),
		retryInitialDelayMs: readNumber(config, 'retryInitialDelayMs', 500),
		retryBackoffFactor: Math.max(1, readNumber(config, 'retryBackoffFactor', 2, 1)),
		retryMaxDelayMs: readNumber(config, 'retryMaxDelayMs', 15000),
		requestTimeoutMs: readNumber(config, 'requestTimeoutMs', 10000),
		logRequests: config.get<boolean>('logRequests', false),
		validateEnabled: config.get<boolean>('validate.enable', true),
		downloadEnabled: jsonConfig.get<boolean>('schemaDownload.enable', true),
		trustedDomains: jsonConfig.get<Record<string, boolean>>('schemaDownload.trustedDomains', {}),
	};
}

/** 计算第 attempt 次重试的退避间隔。attempt 从 0 开始。 */
export function backoffDelay(config: ResolvedConfig, attempt: number): number {
	const raw = config.retryInitialDelayMs * Math.pow(config.retryBackoffFactor, attempt);
	// 加一点抖动，避免多个 schema 同时失败后形成同步重试风暴。
	const jitter = raw * 0.2 * Math.random();
	return Math.min(raw + jitter, config.retryMaxDelayMs);
}

export function affectsCacheConfig(event: vscode.ConfigurationChangeEvent): boolean {
	return event.affectsConfiguration(SECTION) || event.affectsConfiguration('json.schemaDownload');
}
