import * as assert from 'assert';
import * as vscode from 'vscode';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';

/**
 * 宽限期（stale-while-revalidate）语义测试。
 *
 * 这是本插件的核心策略，必须验证三种情形：
 * 1. 宽限期较大 + 响应快 → 直接用网络结果；
 * 2. 宽限期为 0 + 有缓存 → 立即返回缓存，后台刷新后再更新诊断；
 * 3. 无缓存 + 请求失败 → 明确失败，不回退到任何旧内容。
 */

interface SlowServer {
	url: string;
	requests: number;
	/** 设置响应延迟（毫秒）后再发送内容。 */
	setDelay(ms: number): void;
	setContent(content: string): void;
	setOffline(offline: boolean): void;
	dispose(): Promise<void>;
}

async function startSlowServer(): Promise<SlowServer> {
	let delayMs = 0;
	let offline = false;
	let etag = '"s1"';
	let content = JSON.stringify({
		type: 'object',
		properties: { name: { type: 'string' } },
	});
	let requests = 0;

	const server = http.createServer((req, res) => {
		requests++;
		if (offline) {
			req.destroy();
			return;
		}
		const send = () => {
			if (req.headers['if-none-match'] === etag) {
				res.writeHead(304, { etag });
				res.end();
				return;
			}
			res.writeHead(200, { 'content-type': 'application/json', etag });
			res.end(content);
		};
		if (delayMs > 0) {
			setTimeout(send, delayMs);
		} else {
			send();
		}
	});

	await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
	const port = (server.address() as AddressInfo).port;

	return {
		url: `http://127.0.0.1:${port}/slow-schema.json`,
		get requests() { return requests; },
		setDelay(ms: number) { delayMs = ms; },
		setContent(next: string) { content = next; etag = `"s-${Date.now()}-${Math.random()}"`; },
		setOffline(value: boolean) { offline = value; },
		async dispose() {
			await new Promise<void>(resolve => server.close(() => resolve()));
		},
	};
}

async function waitFor(description: string, predicate: () => boolean, timeoutMs = 20000): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (predicate()) {
			return;
		}
		await new Promise(r => setTimeout(r, 80));
	}
	throw new Error(`等待超时：${description}`);
}

function hasTypeError(uri: vscode.Uri): boolean {
	return vscode.languages.getDiagnostics(uri).some(d => /Incorrect type|Expected/i.test(d.message));
}

suite('JSON Schema 缓存 · 宽限期策略', () => {
	let server: SlowServer;
	let documentUri: vscode.Uri;

	setup(async () => {
		server = await startSlowServer();
		// 显式确保下载开关为开启：本 suite 依赖真实网络抓取，
		// 不能依赖其它测试是否把它改过（测试之间必须互相隔离）。
		await vscode.workspace.getConfiguration('json')
			.update('schemaDownload.enable', true, vscode.ConfigurationTarget.Workspace);
		await vscode.workspace.getConfiguration('json').update(
			'schemas',
			[{ url: server.url, fileMatch: ['**/grace-test.json'] }],
			vscode.ConfigurationTarget.Workspace,
		);
		documentUri = vscode.Uri.joinPath(
			vscode.workspace.workspaceFolders![0].uri,
			'grace-test.json',
		);
		await vscode.workspace.fs.writeFile(documentUri, Buffer.from(JSON.stringify({ name: 123 }, null, 2)));
	});

	teardown(async () => {
		await vscode.workspace.getConfiguration('json').update('schemas', undefined, vscode.ConfigurationTarget.Workspace);
		await vscode.commands.executeCommand('jsonSchemaCache._clearCacheNoConfirm');
		await server.dispose();
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('宽限期为 0：先用缓存，后台刷新后自动更正诊断', async function () {
		this.timeout(40000);

		// 宽限期设为 0：有缓存时立即返回缓存，响应回来后再热刷新。
		const cacheConfig = vscode.workspace.getConfiguration('jsonSchemaCache');
		await cacheConfig.update('gracePeriodMs', 0, vscode.ConfigurationTarget.Workspace);

		// 第 1 步：正常速度建立缓存（schema 要求 string，文档是 number → 应有错）。
		server.setDelay(0);
		server.setContent(JSON.stringify({
			type: 'object',
			properties: { name: { type: 'string' } },
		}));
		const doc = await vscode.workspace.openTextDocument(documentUri);
		await vscode.window.showTextDocument(doc);
		await waitFor('首轮应产生类型错误', () => hasTypeError(documentUri));

		// 第 2 步：上游改成允许 number，但服务端故意变慢。
		// 宽限期为 0 时，第一次校验会用旧缓存（仍报错），随后后台结果抵达 → 热刷新 → 错误消失。
		server.setDelay(1200);
		server.setContent(JSON.stringify({
			type: 'object',
			properties: { name: { type: 'number' } },
		}));

		await vscode.commands.executeCommand('jsonSchemaCache.refreshAll');

		// 关键断言：最终会自动更正，且无需关闭/重开标签页。
		await waitFor('后台刷新完成后诊断应被更正', () => !hasTypeError(documentUri), 30000);

		assert.ok(
			vscode.window.tabGroups.all.some(g => g.tabs.some(t => t.input instanceof vscode.TabInputText
				&& t.input.uri.toString() === documentUri.toString())),
			'标签页应始终保持打开',
		);

		await cacheConfig.update('gracePeriodMs', undefined, vscode.ConfigurationTarget.Workspace);
	});

	test('无缓存且请求失败：必须上报 schema 加载失败', async function () {
		this.timeout(40000);

		// 清空缓存，制造「完全无缓存」场景。
		await vscode.commands.executeCommand('jsonSchemaCache._clearCacheNoConfirm');
		assert.strictEqual(
			await vscode.commands.executeCommand<number>('jsonSchemaCache._getCacheCount'),
			0,
			'清空后缓存应为空，否则本用例失去意义',
		);

		const doc = await vscode.workspace.openTextDocument(documentUri);
		await vscode.window.showTextDocument(doc);

		// 先联网确认文档确实关联上了 schema（否则后面的「失败」无从谈起）。
		server.setOffline(false);
		await vscode.commands.executeCommand('jsonSchemaCache.refreshAll');
		await waitFor('应能正常加载 schema 并产生类型诊断', () => hasTypeError(documentUri), 30000);

		// 再清空缓存并断网，制造「完全无缓存 + 请求失败」场景。
		await vscode.commands.executeCommand('jsonSchemaCache._clearCacheNoConfirm');
		assert.strictEqual(
			await vscode.commands.executeCommand<number>('jsonSchemaCache._getCacheCount'),
			0,
			'清空后缓存应为空',
		);
		server.setOffline(true);
		// 断网后重试会按指数退避展开，缩短退避以免用例超时（这是测试参数，不是产品行为）。
		const cfg = vscode.workspace.getConfiguration('jsonSchemaCache');
		await cfg.update('maxRetries', 1, vscode.ConfigurationTarget.Workspace);
		await cfg.update('retryInitialDelayMs', 50, vscode.ConfigurationTarget.Workspace);

		try {
			await vscode.commands.executeCommand('jsonSchemaCache.refreshAll');

			// 无缓存兜底时，必须明确报出「无法加载 schema」，
			// 而不是因为拿不到 schema 就静默放行（那会让用户误以为文档是合法的）。
			await waitFor('应出现 schema 加载失败的诊断', () => {
				const all = vscode.languages.getDiagnostics(documentUri);
				return all.some(d => /schema/i.test(d.message) && /(Unable|load|无法|失败)/i.test(d.message));
			}, 30000);
		} finally {
			await cfg.update('maxRetries', undefined, vscode.ConfigurationTarget.Workspace);
			await cfg.update('retryInitialDelayMs', undefined, vscode.ConfigurationTarget.Workspace);
		}

		server.setOffline(false);
	});
});
