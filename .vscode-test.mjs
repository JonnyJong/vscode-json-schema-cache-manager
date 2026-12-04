import { defineConfig } from '@vscode/test-cli';
import * as path from 'node:path';

/**
 * 集成测试配置。
 *
 * `--user-data-dir` / `--extensions-dir` 指向工作区内目录：
 * 本机沙箱下默认位置不可写，且这样能让测试之间互不污染。
 */
export default defineConfig({
	files: 'out/test/**/*.test.js',
	workspaceFolder: path.resolve('tmp/test-workspace'),
	launchArgs: [
		'--ozone-platform=x11',
		'--disable-gpu',
		'--no-sandbox',
		`--user-data-dir=${path.resolve('tmp/user-data')}`,
		`--extensions-dir=${path.resolve('tmp/extensions')}`,
		'--disable-workspace-trust',
	],
	mocha: {
		ui: 'tdd',
		timeout: 60000,
	},
});
