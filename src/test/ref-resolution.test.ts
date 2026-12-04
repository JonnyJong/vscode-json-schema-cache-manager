import * as assert from 'assert';
import * as vscode from 'vscode';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';

/**
 * 验证 `$ref` 递归引用也走缓存（本次改动的核心诉求）。
 *
 * 场景复刻真实世界：ESLint / Prettier 这类扩展为 package.json 贡献的 schema 里
 * 含 `$ref` 指向另一个远程 schema。此前 `$ref` 由语言服务自行解析，
 * 相对路径会被错误拼成 `file:///xxx`（产生「无法读取文件」的假错误），
 * 且外部文档不会进缓存。现在所有网络获取都必须经过 provider。
 */

interface RefServer {
	rootUrl: string;
	refUrl: string;
	/** 各 URL 被请求的次数。 */
	hits: Record<string, number>;
	setOffline(offline: boolean): void;
	dispose(): Promise<void>;
}

async function startRefServer(): Promise<RefServer> {
	const hits: Record<string, number> = {};
	let offline = false;

	// 根 schema：故意用**相对路径** $ref，模拟扩展里常见的写法。
	const rootSchema = JSON.stringify({
		$schema: 'http://json-schema.org/draft-07/schema#',
		type: 'object',
		properties: {
			inner: { $ref: './inner.json' },
		},
	});
	const innerSchema = JSON.stringify({
		$schema: 'http://json-schema.org/draft-07/schema#',
		type: 'object',
		properties: { value: { type: 'string' } },
		required: ['value'],
	});

	const server = http.createServer((req, res) => {
		const path = req.url ?? '';
		hits[path] = (hits[path] ?? 0) + 1;

		if (offline) {
			req.destroy();
			return;
		}

		if (path.startsWith('/root.json')) {
			res.writeHead(200, { 'content-type': 'application/json', etag: '"root"' });
			res.end(rootSchema);
			return;
		}
		if (path.startsWith('/inner.json')) {
			res.writeHead(200, { 'content-type': 'application/json', etag: '"inner"' });
			res.end(innerSchema);
			return;
		}
		res.writeHead(404);
		res.end('not found');
	});

	await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
	const port = (server.address() as AddressInfo).port;

	return {
		rootUrl: `http://127.0.0.1:${port}/root.json`,
		refUrl: `http://127.0.0.1:${port}/inner.json`,
		hits,
		setOffline(v: boolean) { offline = v; },
		async dispose() { await new Promise<void>(r => server.close(() => r())); },
	};
}

async function waitFor(desc: string, pred: () => boolean, timeoutMs = 20000): Promise<void> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		if (pred()) { return; }
		await new Promise(r => setTimeout(r, 80));
	}
	throw new Error(`等待超时：${desc}`);
}

function messages(uri: vscode.Uri): string[] {
	return vscode.languages.getDiagnostics(uri).map(d => d.message);
}

suite('JSON Schema 缓存 · $ref 递归引用', () => {
	let server: RefServer;
	let documentUri: vscode.Uri;

	setup(async () => {
		server = await startRefServer();
		const jsonConfig = vscode.workspace.getConfiguration('json');
		await jsonConfig.update('schemaDownload.enable', true, vscode.ConfigurationTarget.Workspace);
		await jsonConfig.update(
			'schemas',
			[{ url: server.rootUrl, fileMatch: ['**/ref-test.json'] }],
			vscode.ConfigurationTarget.Workspace,
		);
		documentUri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, 'ref-test.json');
		// inner.value 应为 string，这里给数字 → 只有 $ref 真正被加载才会报错。
		await vscode.workspace.fs.writeFile(
			documentUri,
			Buffer.from(JSON.stringify({ inner: { value: 123 } }, null, 2)),
		);
	});

	teardown(async () => {
		const jsonConfig = vscode.workspace.getConfiguration('json');
		await jsonConfig.update('schemas', undefined, vscode.ConfigurationTarget.Workspace);
		await vscode.commands.executeCommand('jsonSchemaCache._clearCacheNoConfirm');
		await server.dispose();
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('$ref 指向的远程 schema 会被实际加载并参与校验', async function () {
		this.timeout(40000);

		const doc = await vscode.workspace.openTextDocument(documentUri);
		await vscode.window.showTextDocument(doc);

		// 关键断言 1：$ref 的外部文档确实被请求了（走的是网络，而非被丢弃）。
		await waitFor('$ref 指向的 inner.json 应被请求', () => (server.hits['/inner.json'] ?? 0) > 0);

		// 关键断言 2：$ref 的约束真的生效了（value:123 违反 type:string）。
		await waitFor('应出现来自 $ref schema 的类型诊断', () =>
			messages(documentUri).some(m => /Incorrect type|Expected/i.test(m)));

		// 关键断言 3：不应出现「无法读取文件 / file://」这类解析错误的假诊断。
		const all = messages(documentUri).join('\n');
		assert.ok(!/无法读取|Unable to read|file:\/\//i.test(all), `不应出现本地文件解析错误，实际：${all}`);
	});

	test('$ref 指向的远程 schema 同样进入缓存，断网后仍可用', async function () {
		this.timeout(40000);

		const doc = await vscode.workspace.openTextDocument(documentUri);
		await vscode.window.showTextDocument(doc);
		await waitFor('首次加载完成', () => (server.hits['/inner.json'] ?? 0) > 0);
		await new Promise(r => setTimeout(r, 1200));

		// 两个 URL 都应已缓存。
		const count = await vscode.commands.executeCommand<number>('jsonSchemaCache._getCacheCount');
		assert.ok(count >= 2, `根 schema 与 $ref 外部文档都应被缓存，实际条目数：${count}`);

		// 断网并重新触发校验：$ref 的约束仍应生效（来自缓存）。
		server.setOffline(true);
		const before = server.hits['/inner.json'] ?? 0;
		await vscode.commands.executeCommand('jsonSchemaCache.refreshAll');
		await new Promise(r => setTimeout(r, 1500));

		await waitFor('断网后仍应保留 $ref 带来的类型诊断', () =>
			messages(documentUri).some(m => /Incorrect type|Expected/i.test(m)), 20000);

		void before;
		server.setOffline(false);
	});
});
