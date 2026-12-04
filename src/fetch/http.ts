/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { xhr, configure as configureRequestLight, getErrorStatusDescription } from 'request-light';
import type { ResolvedConfig } from '../util/config';
import { backoffDelay } from '../util/config';
import type { Logger } from '../util/logger';

/** 一次抓取请求的元信息，用于缓存写入。 */
export interface FetchMetadata {
	/** 最终 URL（跟随重定向之后）。 */
	finalUrl: string;
	etag?: string;
	lastModified?: string;
	contentType?: string;
	/** 重定向跳数，便于诊断。 */
	redirectCount: number;
	status: number;
}

export type FetchOutcome =
	/** 拿到新内容（200 系列）。 */
	| { kind: 'modified'; content: string; meta: FetchMetadata }
	/** 服务端确认缓存仍然有效（304）。 */
	| { kind: 'not-modified'; meta: FetchMetadata }
	/** 请求失败（网络错误、非预期状态码、重试用尽）。 */
	| { kind: 'error'; error: FetchError };

export class FetchError extends Error {
	constructor(
		message: string,
		readonly status?: number,
		readonly retryable = false,
	) {
		super(message);
		this.name = 'FetchError';
	}
}

export interface FetchOptions {
	/** 缓存里已有的 ETag，用于条件请求。 */
	etag?: string;
	/** 缓存里已有的 Last-Modified，用于条件请求。 */
	lastModified?: string;
	/** 外部取消（例如文档关闭、扩展停用）。 */
	token?: vscode.CancellationToken;
}

const MAX_REDIRECTS = 10;

/**
 * Schema 抓取器：负责条件请求、重定向跟随与失败重试。
 *
 * 关于重定向：为了让缓存知道「哪个 URL 才是真正的内容出处」，
 * 这里手动跟随 301/302/303/307/308，而不是交给 request-light 内部处理。
 * 这样能记录最终 URL，并在跨主机跳转时丢掉上一跳的条件请求头——
 * 否则会把 A 站的 ETag 发给 B 站，导致命中概率下降甚至 412。
 */
export class SchemaFetcher {
	private proxyConfigured: string | undefined;
	private strictSSLApplied: boolean | undefined;

	constructor(
		private readonly config: ResolvedConfig,
		private readonly log: Logger,
	) {
		this.applyProxy();
	}

	/** 读取 `http.proxy` / `http.proxyStrictSSL`，与内置 JSON 扩展保持一致的代理行为。 */
	applyProxy(): void {
		const httpConfig = vscode.workspace.getConfiguration('http');
		const proxy = httpConfig.get<string>('proxy') ?? '';
		const strictSSL = httpConfig.get<boolean>('proxyStrictSSL', true);
		if (this.proxyConfigured !== proxy || this.strictSSLApplied !== strictSSL) {
			try {
				configureRequestLight(proxy || undefined, strictSSL);
				this.proxyConfigured = proxy;
				this.strictSSLApplied = strictSSL;
				this.log.debug(`代理设置已应用：proxy="${proxy || '<无>'}", strictSSL=${strictSSL}`);
			} catch (error) {
				this.log.warn(`应用代理设置失败：${String(error)}`);
			}
		}
	}

	/**
	 * 抓取一个 schema。
	 *
	 * 失败会按配置退避重试；`cancel` 触发时立即终止且不重试（正常退出路径）。
	 */
	async fetch(url: string, options: FetchOptions = {}): Promise<FetchOutcome> {
		const attempts = this.config.maxRetries + 1;
		let lastError: FetchError | undefined;

		for (let attempt = 0; attempt < attempts; attempt++) {
			if (options.token?.isCancellationRequested) {
				return { kind: 'error', error: new FetchError('请求已取消') };
			}
			try {
				return await this.fetchOnce(url, options);
			} catch (error) {
				const fetchError = error instanceof FetchError
					? error
					: new FetchError(String(error));
				lastError = fetchError;

				const isLast = attempt === attempts - 1;
				if (!fetchError.retryable || isLast) {
					this.log.warn(`schema 抓取失败（不再重试）：${url} — ${fetchError.message}`);
					return { kind: 'error', error: fetchError };
				}

				const delay = backoffDelay(this.config, attempt);
				this.log.debug(`schema 抓取失败，${delay}ms 后重试（第 ${attempt + 1}/${attempts - 1} 次）：${url} — ${fetchError.message}`);
				await this.sleep(delay, options.token);
			}
		}

		return { kind: 'error', error: lastError ?? new FetchError('未知错误') };
	}

	private sleep(ms: number, token?: vscode.CancellationToken): Promise<void> {
		return new Promise(resolve => {
			let done = false;
			const finish = () => {
				if (done) {
					return;
				}
				done = true;
				clearTimeout(timer);
				subscription?.dispose();
				resolve();
			};
			const timer = setTimeout(finish, ms);
			const subscription = token?.onCancellationRequested(finish);
		});
	}

	/** 执行一次请求，包含重定向跟随。 */
	private async fetchOnce(url: string, options: FetchOptions): Promise<FetchOutcome> {
		let currentUrl = url;
		let redirectCount = 0;
		let etag = options.etag;
		let lastModified = options.lastModified;

		for (;;) {
			const headers: Record<string, string> = {
				'Accept': 'application/json, application/schema+json, */*',
				'Accept-Encoding': 'gzip, deflate',
				'User-Agent': `${vscode.env.appName} (${vscode.env.appHost}) json-schema-cache-manager`,
			};
			if (etag) {
				headers['If-None-Match'] = etag;
			}
			if (lastModified) {
				headers['If-Modified-Since'] = lastModified;
			}

			this.log.debug(`请求 schema：${currentUrl}${etag ? ` (If-None-Match: ${etag})` : ''}`);

			let response;
			try {
				response = await xhr({
					url: currentUrl,
					headers,
					// 手动跟随重定向，因此这里显式置 0。
					followRedirects: 0,
					timeout: this.config.requestTimeoutMs,
					token: options.token as never,
				});
			} catch (rawError) {
				const err = rawError as { status?: number; responseText?: string; headers?: Record<string, string> };

				if (err?.status === 304) {
					this.log.debug(`命中缓存（304 Not Modified）：${currentUrl}`);
					return {
						kind: 'not-modified',
						meta: {
							finalUrl: currentUrl,
							etag: pickHeader(err.headers, 'etag') ?? etag,
							lastModified: pickHeader(err.headers, 'last-modified') ?? lastModified,
							contentType: pickHeader(err.headers, 'content-type'),
							redirectCount,
							status: 304,
						},
					};
				}

				if (typeof err?.status === 'number' && isRedirect(err.status)) {
					const location = pickHeader(err.headers, 'location');
					if (!location) {
						throw new FetchError(`重定向缺少 Location 头（${err.status}）`, err.status);
					}
					redirectCount++;
					const nextUrl = resolveLocation(currentUrl, location);
					if (redirectCount > MAX_REDIRECTS) {
						throw new FetchError(`重定向次数过多（超过 ${MAX_REDIRECTS} 次）`);
					}
					this.log.debug(`跟随重定向 ${err.status}：${currentUrl} → ${nextUrl}`);
					// 只有同源才保留条件请求头，跨主机时参考的是另一份资源。
					if (new URL(nextUrl).origin !== new URL(currentUrl).origin) {
						etag = undefined;
						lastModified = undefined;
					}
					currentUrl = nextUrl;
					continue;
				}

				throw this.toFetchError(err, currentUrl);
			}

			const status = response.status;
			const responseHeaders = response.headers as Record<string, string>;
			const meta: FetchMetadata = {
				finalUrl: currentUrl,
				etag: pickHeader(responseHeaders, 'etag'),
				lastModified: pickHeader(responseHeaders, 'last-modified'),
				contentType: pickHeader(responseHeaders, 'content-type'),
				redirectCount,
				status,
			};

			if (status === 304) {
				this.log.debug(`命中缓存（304 Not Modified）：${currentUrl}`);
				return { kind: 'not-modified', meta: { ...meta, etag: meta.etag ?? etag, lastModified: meta.lastModified ?? lastModified } };
			}

			if (status >= 200 && status < 300) {
				this.log.debug(`获取成功：${currentUrl}（${response.responseText.length} 字符）`);
				return { kind: 'modified', content: response.responseText, meta };
			}

			throw this.toFetchError({ status, responseText: response.responseText }, currentUrl);
		}
	}

	private toFetchError(
		err: { status?: number; responseText?: string },
		url: string,
	): FetchError {
		const status = err?.status;
		const rawMessage = err?.responseText ?? '';

		// request-light 在网络层失败（DNS、连接被拒、超时、TLS 等）时，
		// 会把 status 伪造成 404，responseText 形如
		//   "Unable to connect to <url>. Error: <cause>"
		// 若直接按 404 处理会被判为不可重试，把瞬时网络故障误报成「资源不存在」。
		// 因此这里必须先识别这类伪装，按可重试的网络错误处理。
		const looksLikeNetworkFailure = /Unable to (connect|access) to /i.test(rawMessage);

		if (looksLikeNetworkFailure || typeof status !== 'number') {
			const message = rawMessage || '网络请求失败';
			return new FetchError(message, undefined, true);
		}

		const description = getErrorStatusDescription(status) || `HTTP ${status}`;
		const body = rawMessage.substring(0, 200).replace(/\s+/g, ' ').trim();
		const message = `${description}${body ? `：${body}` : ''}`;

		// 5xx 与 429（限流）属于可恢复错误；4xx（除 408/429）重试也没有意义。
		const retryable = status >= 500 || status === 408 || status === 429;
		return new FetchError(`${message} (${url})`, status, retryable);
	}

	dispose(): void {
		// 本类不持有需要释放的资源，保留方法以匹配统一的生命周期管理。
	}
}

function isRedirect(status: number): boolean {
	return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function resolveLocation(base: string, location: string): string {
	try {
		return new URL(location, base).toString();
	} catch {
		return location;
	}
}

/** 响应头大小写不敏感地取值。 */
function pickHeader(headers: Record<string, string | string[] | undefined> | undefined, name: string): string | undefined {
	if (!headers) {
		return undefined;
	}
	const value = headers[name] ?? headers[name.toLowerCase()] ?? headers[name.toUpperCase()];
	if (Array.isArray(value)) {
		return value[0];
	}
	return value;
}
