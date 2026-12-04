/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

/**
 * 扩展的统一输出通道。Debug 级日志受 `jsonSchemaCache.logRequests` 控制，
 * 其余消息始终写入，避免泄漏敏感 URL（只在开启时才输出完整 URL 与请求头）。
 */
export class Logger implements vscode.Disposable {
	private readonly channel: vscode.LogOutputChannel;

	constructor(name: string) {
		this.channel = vscode.window.createOutputChannel(name, { log: true });
	}

	private get verbose(): boolean {
		return vscode.workspace.getConfiguration('jsonSchemaCache').get<boolean>('logRequests', false);
	}

	trace(message: string, ...args: unknown[]): void {
		this.channel.trace(message, ...args);
	}

	debug(message: string, ...args: unknown[]): void {
		if (this.verbose) {
			this.channel.debug(message, ...args);
		} else {
			this.channel.trace(message, ...args);
		}
	}

	info(message: string, ...args: unknown[]): void {
		this.channel.info(message, ...args);
	}

	warn(message: string, ...args: unknown[]): void {
		this.channel.warn(message, ...args);
	}

	error(message: string, ...args: unknown[]): void {
		this.channel.error(message, ...args);
	}

	show(preserveFocus = true): void {
		this.channel.show(preserveFocus);
	}

	dispose(): void {
		this.channel.dispose();
	}
}
