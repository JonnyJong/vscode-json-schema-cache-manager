import * as assert from 'assert';
import * as vscode from 'vscode';
import * as http from 'node:http';
import { AddressInfo } from 'node:net';

/**
 * 验证 `json.schemaDownload.enable` 与本扩展的关系。
 *
 * 结论预期：**不能关**。本扩展按需求复用了内置的这个开关作为「是否允许联网下载」的
 * 唯一判据，关掉它会让本扩展自己也拒绝请求——而它是替代内置抓取链路的，
 * 所以关掉等于把整个插件废掉（只剩已有缓存可用）。
 */
suite('JSON Schema 缓存 · 下载开关语义', () => {
	let server: http.Server;
	let schemaUrl: string;
	let documentUri: vscode.Uri;
	let hits = 0;

	setup(async () => {
		hits = 0;
		const content = JSON.stringify({ type: 'object', properties: { name: { type: 'string' } } });
		server = http.createServer((_req, res) => {
			hits++;
			res.writeHead(200, { 'content-type': 'application/json', etag: '"x1"' });
			res.end(content);
		});
		await new Promise<void>(r => server.listen(0, '127.0.0.1', r));
		schemaUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/dl.json`;

		await vscode.workspace.getConfiguration('json').update(
			'schemas',
			[{ url: schemaUrl, fileMatch: ['**/dl-test.json'] }],
			vscode.ConfigurationTarget.Workspace,
		);
		documentUri = vscode.Uri.joinPath(
			vscode.workspace.workspaceFolders![0].uri,
			'dl-test.json',
		);
		await vscode.workspace.fs.writeFile(documentUri, Buffer.from(JSON.stringify({ name: 123 }, null, 2)));
	});

	teardown(async () => {
		const jsonConfig = vscode.workspace.getConfiguration('json');
		await jsonConfig.update('schemas', undefined, vscode.ConfigurationTarget.Workspace);
		await jsonConfig.update('schemaDownload.enable', undefined, vscode.ConfigurationTarget.Workspace);
		await vscode.commands.executeCommand('jsonSchemaCache._clearCacheNoConfirm');
		await new Promise<void>(r => server.close(() => r()));
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('关闭 json.schemaDownload.enable 会让本扩展也拒绝下载', async function () {
		this.timeout(40000);

		// 先确认默认（开启）时是能正常抓取的。
		await vscode.commands.executeCommand('jsonSchemaCache._clearCacheNoConfirm');
		const doc = await vscode.workspace.openTextDocument(documentUri);
		await vscode.window.showTextDocument(doc);

		const start = Date.now();
		while (hits === 0 && Date.now() - start < 15000) {
			await new Promise(r => setTimeout(r, 100));
		}
		assert.ok(hits > 0, '默认开启时应能请求到 schema');

		// 关掉下载开关，清缓存后再次触发。
		await vscode.workspace.getConfiguration('json')
			.update('schemaDownload.enable', false, vscode.ConfigurationTarget.Workspace);
		await vscode.commands.executeCommand('jsonSchemaCache._clearCacheNoConfirm');
		// 记录此刻已缓存的 URL，稍后断言「被阻止的这个 URL 不在其中」。
		// 不能要求总数为 0：清空瞬间其它文档仍可能触发写入。
		const cachedBefore = (await vscode.commands.executeCommand<string[]>('jsonSchemaCache._getCachedUris')) ?? [];
		assert.ok(!cachedBefore.includes(schemaUrl), '清空后该 URL 不应仍在缓存中');

		const hitsBefore = hits;
		await vscode.commands.executeCommand('jsonSchemaCache.refreshAll');
		await new Promise(r => setTimeout(r, 2500));

		assert.strictEqual(
			hits, hitsBefore,
			'开关关闭后本扩展不应再发出请求（说明它把内置开关当成了自己的下载开关）',
		);

		// 且被阻止的这个 schema 没有进入缓存，证明是「被策略阻止」而非「请求失败」。
		// 注意不能断言「缓存总数为 0」：清空后其它 suite 仍可能写入别的 schema。
		const cached = await vscode.commands.executeCommand<string[]>('jsonSchemaCache._getCachedUris');
		assert.ok(
			!cached.some(u => u === schemaUrl),
			`被阻止的 schema 不应进入缓存，实际缓存：${JSON.stringify(cached)}`,
		);
	});
});
