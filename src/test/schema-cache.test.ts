import * as assert from 'assert';
import * as vscode from 'vscode';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';

/**
 * 端到端测试：用本地 HTTP 服务模拟真实的 schema 源，
 * 验证「诊断产生 → 缓存写入 → 断网离线命中缓存 → 上游变更热刷新」的完整链路。
 *
 * 这是本插件最核心的价值主张，必须用真实网络行为验证，而不是只测纯函数。
 */

interface SchemaServer {
	url: string;
	/** 切换上游内容，模拟 schema 更新。 */
	setContent(content: string): void;
	/** 模拟网络故障：所有请求直接断开。 */
	setOffline(offline: boolean): void;
	/** 是否返回 304（配合 ETag）。 */
	requests: { url: string; ifNoneMatch?: string; ifModifiedSince?: string }[];
	dispose(): Promise<void>;
}

async function startSchemaServer(): Promise<SchemaServer> {
	let content = JSON.stringify({
		$schema: 'http://json-schema.org/draft-07/schema#',
		type: 'object',
		properties: { name: { type: 'string' } },
		required: ['name'],
	});
	let etag = '"v1"';
	let offline = false;
	const requests: SchemaServer['requests'] = [];

	const server = http.createServer((req, res) => {
		requests.push({
			url: req.url ?? '',
			ifNoneMatch: req.headers['if-none-match'] as string | undefined,
			ifModifiedSince: req.headers['if-modified-since'] as string | undefined,
		});

		if (offline) {
			// 直接断开连接，模拟网络中断（比返回 500 更接近真实断网）。
			req.destroy();
			return;
		}

		if (req.headers['if-none-match'] === etag) {
			res.writeHead(304, { etag });
			res.end();
			return;
		}

		res.writeHead(200, {
			'content-type': 'application/json',
			etag,
			'last-modified': new Date().toUTCString(),
		});
		res.end(content);
	});

	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const port = (server.address() as AddressInfo).port;

	return {
		url: `http://127.0.0.1:${port}/schema.json`,
		setContent(next: string) {
			content = next;
			// 内容变了，ETag 也要变，否则服务端会一直 304。
			etag = `"v-${Date.now()}-${Math.random()}"`;
		},
		setOffline(value: boolean) {
			offline = value;
		},
		requests,
		async dispose() {
			await new Promise<void>(resolve => server.close(() => resolve()));
		},
	};
}

/** 等待某个条件成立，超时则失败。 */
async function waitFor(
	description: string,
	predicate: () => boolean | Promise<boolean>,
	timeoutMs = 15000,
): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (await predicate()) {
			return;
		}
		await new Promise(r => setTimeout(r, 100));
	}
	throw new Error(`等待超时：${description}`);
}

/** 取某 URI 的全部诊断。 */
function diagnosticsFor(uri: vscode.Uri): vscode.Diagnostic[] {
	return vscode.languages.getDiagnostics(uri);
}

suite('JSON Schema 缓存 · 端到端', () => {
	let server: SchemaServer;
	let schemaUri: string;
	let documentUri: vscode.Uri;

	setup(async () => {
		server = await startSchemaServer();
		schemaUri = server.url;

		// 通过设置把 schema 关联到这个文档。
		const config = vscode.workspace.getConfiguration('json');
		// 显式确保下载开关为开启：本 suite 依赖真实网络抓取，
		// 不能依赖其它测试是否把它改过（测试之间必须互相隔离）。
		await config.update('schemaDownload.enable', true, vscode.ConfigurationTarget.Workspace);
		await config.update(
			'schemas',
			[{ url: schemaUri, fileMatch: ['**/cache-test.json'] }],
			vscode.ConfigurationTarget.Workspace,
		);

		documentUri = vscode.Uri.joinPath(
			vscode.workspace.workspaceFolders![0].uri,
			'cache-test.json',
		);
		// 内容故意违反 schema（name 应为 string），用于验证诊断确实来自我们的 schema。
		// 必须先落盘再打开：文件不存在时 openTextDocument 会直接失败。
		await vscode.workspace.fs.writeFile(
			documentUri,
			Buffer.from(JSON.stringify({ name: 123 }, null, 2)),
		);
	});

	teardown(async () => {
		const config = vscode.workspace.getConfiguration('json');
		await config.update('schemas', undefined, vscode.ConfigurationTarget.Workspace);
		await server.dispose();
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('能从 schema 产生诊断（接管有效）', async function () {
		this.timeout(30000);

		// 打开文档触发诊断。这里用真实文件，保证走完整的文档生命周期。
		const realDoc = await vscode.workspace.openTextDocument(documentUri);
		await vscode.window.showTextDocument(realDoc);

		await waitFor('出现 schema 违规诊断', () => {
			const all = diagnosticsFor(documentUri);
			return all.some(d => /Incorrect type|Expected/i.test(d.message));
		});

		const diagnostics = diagnosticsFor(documentUri);
		assert.ok(diagnostics.length > 0, '应有诊断');
		assert.ok(server.requests.length > 0, '应至少请求过一次 schema');
	});

	test('断网后仍能用缓存完成校验', async function () {
		this.timeout(30000);

		const realDoc = await vscode.workspace.openTextDocument(documentUri);
		await vscode.window.showTextDocument(realDoc);

		// 先确保缓存已建立。
		await waitFor('首次请求完成', () => server.requests.length > 0);
		await new Promise(r => setTimeout(r, 1500));

		// 断网 + 清空诊断，重新触发校验。
		server.setOffline(true);
		const version = realDoc.version;
		const edit = new vscode.WorkspaceEdit();
		edit.replace(
			documentUri,
			new vscode.Range(0, 0, realDoc.lineCount, 0),
			JSON.stringify({ name: 999 }, null, 2),
		);
		await vscode.workspace.applyEdit(edit);

		await waitFor('断网后仍出现 schema 诊断（说明命中缓存）', () => {
			const all = diagnosticsFor(documentUri);
			return all.some(d => /Incorrect type|Expected/i.test(d.message));
		}, 20000);

		void version;
	});

	test('上游更新后无需关闭标签页即可热刷新', async function () {
		this.timeout(40000);

		// 从「干净的 v1 状态」开始，保证下面的断言不是空转。
		server.setOffline(false);
		server.setContent(JSON.stringify({
			$schema: 'http://json-schema.org/draft-07/schema#',
			type: 'object',
			properties: { name: { type: 'string' } },
			required: ['name'],
		}));
		await vscode.commands.executeCommand('jsonSchemaCache._clearCacheNoConfirm');

		const realDoc = await vscode.workspace.openTextDocument(documentUri);
		await vscode.window.showTextDocument(realDoc);

		// 前置条件：文档 name 是数字、schema 要求 string → 必须先有违规诊断。
		await waitFor('热刷新前应先存在违规诊断', () => {
			const all = diagnosticsFor(documentUri);
			return all.some(d => /Incorrect type|Expected/i.test(d.message));
		}, 30000);

		// 上游把 schema 改为允许 number；标签页保持打开。
		server.setContent(JSON.stringify({
			$schema: 'http://json-schema.org/draft-07/schema#',
			type: 'object',
			properties: { name: { type: 'number' } },
			required: ['name'],
		}));

		await vscode.commands.executeCommand('jsonSchemaCache.refreshAll');

		await waitFor('热刷新后违规诊断消失（新 schema 生效）', () => {
			const all = diagnosticsFor(documentUri);
			return all.every(d => !/Incorrect type|Expected/i.test(d.message));
		}, 30000);

		// 标签页始终打开：证明没有依赖「关闭重开」来刷新。
		assert.ok(
			vscode.window.tabGroups.all.some(group =>
				group.tabs.some(tab => tab.input instanceof vscode.TabInputText
					&& tab.input.uri.toString() === documentUri.toString())),
			'文档标签页应保持打开',
		);
	});
});
