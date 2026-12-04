import * as assert from 'assert';
import * as vscode from 'vscode';

/**
 * `vscode://` 内置 schema 的加载。
 *
 * 背景：`vscode://schemas/vscode-extensions`（package.json 的 schema）里有
 * `"configurationDefaults": { "$ref": "vscode://schemas/settings/configurationDefaults" }`。
 * 后者由 VS Code 主进程侧的配置服务注册，**在启动初期可能尚未就绪**：
 * 实测启动瞬间读取会抛 EntryNotFound，等待数秒后即可正常读到（约 1.25 MB）。
 *
 * 若把这种时序性失败当成永久失败，package.json 上会留下一条再也消不掉的
 * 「Unable to load schema ...」警告。本用例守护该行为。
 */
suite('JSON Schema 缓存 · vscode 内置 schema', () => {
	let pkgUri: vscode.Uri;

	setup(async () => {
		pkgUri = vscode.Uri.joinPath(vscode.workspace.workspaceFolders![0].uri, 'package.json');
		// engines.vscode 应为 string，这里给数字，只有 schema 真的加载才会报错。
		await vscode.workspace.fs.writeFile(pkgUri, Buffer.from(JSON.stringify({
			name: 'verify-pkg',
			version: '1.0.0',
			engines: { vscode: 123 },
			contributes: { configurationDefaults: { 'editor.fontSize': 12 } },
		}, null, 2)));
	});

	teardown(async () => {
		await vscode.workspace.fs.delete(pkgUri, { useTrash: false });
		await vscode.commands.executeCommand('workbench.action.closeAllEditors');
	});

	test('package.json 校验生效，且不产生 configurationDefaults 的假警告', async function () {
		this.timeout(90000);

		const doc = await vscode.workspace.openTextDocument(pkgUri);
		await vscode.window.showTextDocument(doc);
		await vscode.commands.executeCommand('jsonSchemaCache.refreshAll');

		// 该 schema 体积大且含多层 $ref，递归加载需要时间。
		const start = Date.now();
		let messages: string[] = [];
		while (Date.now() - start < 60000) {
			messages = vscode.languages.getDiagnostics(pkgUri).map(d => d.message);
			if (messages.some(m => /Incorrect type|Expected/i.test(m))) {
				break;
			}
			await new Promise(r => setTimeout(r, 500));
		}

		// 1) schema 确实生效。
		assert.ok(
			messages.some(m => /Incorrect type|Expected/i.test(m)),
			`应检出 engines.vscode 类型错误，实际：${JSON.stringify(messages)}`,
		);

		// 2) 不应为 configurationDefaults 报「无法加载」——
		//    它在启动初期可能读不到，但稍后可用，重试后应当成功。
		assert.ok(
			!messages.some(m => /configurationDefaults/i.test(m)),
			`不应为 configurationDefaults 报警告，实际：${JSON.stringify(messages)}`,
		);
	});
});
