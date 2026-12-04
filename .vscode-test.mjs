import { defineConfig } from '@vscode/test-cli';
import * as path from 'node:path';

/**
 * 集成测试配置。
 *
 * `--user-data-dir` / `--extensions-dir` 指向工作区内目录：
 * 本机沙箱下默认位置不可写，且这样能让测试之间互不污染。
 *
 * 可用环境变量复现「真实用户环境」：
 *   VSCODE_TEST_EXTENSIONS_DIR=~/.vscode/extensions
 * 因为 schema 关联（jsonValidation）来自已安装扩展，空的扩展目录会漏掉
 * 第三方扩展贡献的 schema，从而掩盖与之相关的问题。
 */
const extensionsDir = process.env.VSCODE_TEST_EXTENSIONS_DIR
	? path.resolve(process.env.VSCODE_TEST_EXTENSIONS_DIR.replace(/^~(?=$|\/)/, process.env.HOME ?? ''))
	: path.resolve('tmp/extensions');

export default defineConfig({
	files: 'out/test/**/*.test.js',
	workspaceFolder: path.resolve('tmp/test-workspace'),
	launchArgs: [
		'--ozone-platform=x11',
		'--disable-gpu',
		'--no-sandbox',
		`--user-data-dir=${path.resolve('tmp/user-data')}`,
		`--extensions-dir=${extensionsDir}`,
		'--disable-workspace-trust',
	],
	mocha: {
		ui: 'tdd',
		timeout: 60000,
	},
});
