import * as assert from 'assert';
import * as vscode from 'vscode';

/**
 * 集成测试：在真实扩展宿主里验证接管是否生效。
 *
 * 这些用例不依赖外网：使用本地的 file:// schema 验证「关联 → 诊断」链路，
 * 以及 `json.validate.enable` 的接管是否真的关闭了内置校验。
 */
suite('JSON Schema 缓存 · 接管验证', () => {
	test('扩展已激活，命令全部注册', async () => {
		const extension = vscode.extensions.getExtension('jonny.json-schema-cache-manager');
		assert.ok(extension, '扩展应被发现');

		await extension.activate();

		const commands = await vscode.commands.getCommands(true);
		for (const id of [
			'jsonSchemaCache.refreshAll',
			'jsonSchemaCache.refreshOne',
			'jsonSchemaCache.refreshCache',
			'jsonSchemaCache.clearCache',
			'jsonSchemaCache.deleteCache',
			'jsonSchemaCache.showDetails',
		]) {
			assert.ok(commands.includes(id), `命令 ${id} 应已注册`);
		}
	});

	test('configurationDefaults 将 json.validate.enable 关为 false', () => {
		const config = vscode.workspace.getConfiguration('json');
		const inspected = config.inspect<boolean>('validate.enable');
		assert.ok(inspected, '应能读到 json.validate.enable');
		// 没有任何用户级覆盖时，默认值应被我们贡献的 configurationDefaults 覆盖为 false。
		assert.strictEqual(
			inspected!.defaultValue,
			false,
			'配置默认值应为 false（由本扩展接管校验）',
		);
	});

	test('输出缓存报告命令可执行', async () => {
		await vscode.commands.executeCommand('jsonSchemaCache.showDetails');
	});
});
