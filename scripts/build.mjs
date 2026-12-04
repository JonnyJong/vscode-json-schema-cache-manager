import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');
const production = !watch && process.argv.includes('--production');

/** @type {import('esbuild').BuildOptions} */
const common = {
	entryPoints: ['src/extension.ts'],
	bundle: true,
	platform: 'node',
	target: 'node20',
	format: 'cjs',
	outfile: 'out/extension.js',
	external: ['vscode'],
	sourcemap: production ? false : 'inline',
	minify: production,
	logLevel: 'info',
	mainFields: ['module', 'main'],
	conditions: ['node', 'import'],
};

/** @type {import('esbuild').BuildOptions} */
const tests = {
	entryPoints: ['src/test/**/*.test.ts'],
	outdir: 'out/test',
	entryNames: '[dir]/[name]',
	bundle: true,
	platform: 'node',
	target: 'node20',
	format: 'cjs',
	external: ['vscode', 'mocha', '@vscode/test-electron'],
	sourcemap: false,
	logLevel: 'info',
};

if (watch) {
	const ctx = await esbuild.context(common);
	await ctx.watch();
	console.log('[build] watching...');
} else {
	await esbuild.build(common);
	await esbuild.build(tests);
	console.log(`[build] done${production ? ' (production)' : ''}`);
}
