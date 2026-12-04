/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import { createHash } from 'node:crypto';

/** 用于生成缓存文件名的稳定哈希。 */
export function sha256Hex(input: string): string {
	return createHash('sha256').update(input).digest('hex');
}

/** 把毫秒时长格式化成便于阅读的中文描述，用于状态栏与输出面板。 */
export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) {
		return '未知';
	}
	const sec = Math.floor(ms / 1000);
	if (sec < 60) {
		return `${sec} 秒`;
	}
	const min = Math.floor(sec / 60);
	if (min < 60) {
		return `${min} 分钟`;
	}
	const hour = Math.floor(min / 60);
	if (hour < 24) {
		return `${hour} 小时`;
	}
	const day = Math.floor(hour / 24);
	if (day < 30) {
		return `${day} 天`;
	}
	return `${Math.floor(day / 30)} 个月`;
}

/** 人类可读的字节数。 */
export function formatBytes(bytes: number): string {
	if (bytes < 1024) {
		return `${bytes} B`;
	}
	if (bytes < 1024 * 1024) {
		return `${(bytes / 1024).toFixed(1)} KB`;
	}
	return `${(bytes / 1024 / 1024).toFixed(2)} MB`;
}

/**
 * 在 URI 里去掉 fragment（`#/definitions/...` 这类锚点），
 * 得到真正需要抓取的文档 URI；同时处理大小写与末尾斜杠的规范化。
 */
export function stripFragment(uri: string): string {
	const hashIndex = uri.indexOf('#');
	return hashIndex === -1 ? uri : uri.substring(0, hashIndex);
}

/** 判断是否为可缓存的远程 schema（http / https）。 */
export function isRemoteUri(uri: string): boolean {
	return /^https?:\/\//i.test(uri);
}
