/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

/**
 * 复刻自 VS Code 内置 JSON 扩展的 URL 匹配逻辑（`urlMatch.ts`），
 * 用于 `json.schemaDownload.trustedDomains` 的安全校验，保证与内置行为一致。
 */

interface MatchableUri {
	scheme: string;
	authority: string;
	path: string;
}

const rLocalhost = /^(.+\.)?localhost(:\d+)?$/i;
const r127 = /^127\.0\.0\.1(:\d+)?$/;
const rIPv6Localhost = /^\[::1\](:\d+)?$/;

function isLocalhostAuthority(authority: string): boolean {
	return rLocalhost.test(authority) || r127.test(authority) || rIPv6Localhost.test(authority);
}

function asMatchableUri(raw: string): MatchableUri {
	const url = new URL(raw);
	return {
		scheme: url.protocol.replace(/:$/, ''),
		authority: url.host,
		path: url.pathname,
	};
}

function matchesAuthority(urlAuthority: string, patternAuthority: string): boolean {
	const a = urlAuthority.toLowerCase();
	const p = patternAuthority.toLowerCase();
	if (p === a) {
		return true;
	}
	if (p.startsWith('*.')) {
		const domain = p.substring(2);
		return a === domain || a.endsWith('.' + domain);
	}
	return false;
}

function matchesPath(urlPath: string, patternPath: string): boolean {
	if (!patternPath || patternPath === '/') {
		return true;
	}
	if (urlPath === patternPath) {
		return true;
	}
	if (patternPath.endsWith('/')) {
		return urlPath.startsWith(patternPath);
	}
	return urlPath.startsWith(patternPath + '/') || urlPath === patternPath;
}

/**
 * 判断某个 schema URL 是否可信。
 * 与内置一致：localhost / 127.0.0.1 / [::1] 永远可信；`*` 模式匹配任意地址。
 */
export function isTrustedUrl(rawUrl: string, trustedDomains: Record<string, boolean>): boolean {
	let target: MatchableUri;
	try {
		target = asMatchableUri(rawUrl);
	} catch {
		// URL 都无法解析时，交给调用方按「不可信」处理。
		return false;
	}

	if (isLocalhostAuthority(target.authority)) {
		return true;
	}

	for (const [pattern, isTrusted] of Object.entries(trustedDomains ?? {})) {
		if (typeof pattern !== 'string' || pattern.trim() === '') {
			continue;
		}
		if (pattern === '*') {
			return isTrusted;
		}
		let patternUri: MatchableUri;
		try {
			patternUri = asMatchableUri(pattern);
		} catch {
			continue;
		}
		if (target.scheme !== patternUri.scheme) {
			continue;
		}
		if (!matchesAuthority(target.authority, patternUri.authority)) {
			continue;
		}
		if (!matchesPath(target.path, patternUri.path)) {
			continue;
		}
		return isTrusted;
	}

	return false;
}
