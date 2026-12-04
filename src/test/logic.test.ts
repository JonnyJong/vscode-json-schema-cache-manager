import * as assert from 'assert';
import { FilePatternMatcher, normalizeResourceForMatching } from '../util/glob';
import { readTopLevelSchemaUri, matchesFileMatch, collectSchemaUrisForDocument } from '../schema/associations';
import { backoffDelay, type ResolvedConfig } from '../util/config';

/**
 * 纯逻辑单元测试：fileMatch 语义、`$schema` 解析、退避计算。
 *
 * 这些是插件正确性的地基——`fileMatch` 写错会导致整个插件不生效，
 * 而 `$schema` 解析错误会让文档关联到完全错误的 schema。
 */
suite('JSON Schema 缓存 · 纯逻辑', () => {
	suite('fileMatch 匹配', () => {
		test('文件名模式匹配任意目录下的同名文件', () => {
			const matcher = new FilePatternMatcher(['package.json']);
			assert.strictEqual(matcher.matches(normalizeResourceForMatching('file:///home/a/package.json')), true);
			assert.strictEqual(matcher.matches(normalizeResourceForMatching('file:///deep/nest/package.json')), true);
			assert.strictEqual(matcher.matches(normalizeResourceForMatching('file:///home/a/package-lock.json')), false);
		});

		test('通配符只在单层内匹配', () => {
			const matcher = new FilePatternMatcher(['*.openapi.json']);
			assert.strictEqual(matcher.matches(normalizeResourceForMatching('file:///a/x.openapi.json')), true);
		});

		test('路径模式按层级匹配', () => {
			const matcher = new FilePatternMatcher(['/.vscode/settings.json']);
			assert.strictEqual(matcher.matches(normalizeResourceForMatching('file:///w/.vscode/settings.json')), true);
			assert.strictEqual(matcher.matches(normalizeResourceForMatching('file:///w/other/settings.json')), false);
		});

		test('排除模式优先级更高', () => {
			const matcher = new FilePatternMatcher(['*.schema.json', '!user*.schema.json']);
			assert.strictEqual(matcher.matches(normalizeResourceForMatching('file:///a/foo.schema.json')), true);
			assert.strictEqual(matcher.matches(normalizeResourceForMatching('file:///a/user.schema.json')), false);
		});

		test('folderUri 限定作用范围', () => {
			const matcher = new FilePatternMatcher(['*.json'], 'file:///repo1');
			assert.strictEqual(matcher.matches(normalizeResourceForMatching('file:///repo1/a.json')), true);
			assert.strictEqual(matcher.matches(normalizeResourceForMatching('file:///repo2/a.json')), false);
		});

		test('matchesFileMatch 便捷函数', () => {
			assert.strictEqual(matchesFileMatch('file:///x/package.json', ['package.json']), true);
			assert.strictEqual(matchesFileMatch('file:///x/tsconfig.json', ['package.json']), false);
		});
	});

	suite('$schema 解析', () => {
		test('标准写法', () => {
			const text = '{\n  "$schema": "https://json.schemastore.org/package.json",\n  "name": "x"\n}';
			assert.strictEqual(readTopLevelSchemaUri(text), 'https://json.schemastore.org/package.json');
		});

		test('键顺序靠后也能找到', () => {
			assert.strictEqual(
				readTopLevelSchemaUri('{ "name": "x", "version": "1", "$schema": "https://a/b.json" }'),
				'https://a/b.json',
			);
		});

		test('嵌套对象里的 $schema 不应被当成顶层', () => {
			assert.strictEqual(
				readTopLevelSchemaUri('{ "a": { "$schema": "https://should/not/match.json" } }'),
				undefined,
			);
		});

		test('处理转义序列', () => {
			assert.strictEqual(readTopLevelSchemaUri('{ "$schema": "https://a/b\\u002Ec.json" }'), 'https://a/b.c.json');
		});

		test('非对象文档返回 undefined', () => {
			assert.strictEqual(readTopLevelSchemaUri('[1,2,3]'), undefined);
		});

		test('含注释的 jsonc', () => {
			assert.strictEqual(
				readTopLevelSchemaUri('{\n // 注释\n "$schema": "https://x/y.json"\n}'),
				'https://x/y.json',
			);
		});

		test('字符串值里出现 $schema 字样不应误判', () => {
			assert.strictEqual(
				readTopLevelSchemaUri('{ "description": "the $schema keyword", "name": "x" }'),
				undefined,
			);
		});
	});

	suite('schema 关联收集', () => {
		test('$schema 存在时忽略所有 fileMatch 关联', () => {
			const uris = collectSchemaUrisForDocument(
				'{ "$schema": "https://declared/schema.json" }',
				'file:///w/package.json',
				[{ fileMatch: ['package.json'], uri: 'https://associated/schema.json' }],
				[],
			);
			assert.deepStrictEqual(uris, ['https://declared/schema.json']);
		});

		test('没有 $schema 时按 fileMatch 收集', () => {
			const uris = collectSchemaUrisForDocument(
				'{ "name": "x" }',
				'file:///w/package.json',
				[{ fileMatch: ['package.json'], uri: 'https://associated/schema.json' }],
				[],
			);
			assert.deepStrictEqual(uris, ['https://associated/schema.json']);
		});

		test('去掉 fragment 后去重', () => {
			const uris = collectSchemaUrisForDocument(
				'{ "$schema": "https://a/schema.json#/definitions/x" }',
				'file:///w/package.json',
				[],
				[],
			);
			assert.deepStrictEqual(uris, ['https://a/schema.json']);
		});
	});

	suite('退避计算', () => {
		const config: ResolvedConfig = {
			cacheTtlMs: 0,
			gracePeriodMs: 1000,
			maxRetries: 3,
			retryInitialDelayMs: 500,
			retryBackoffFactor: 2,
			retryMaxDelayMs: 15000,
			requestTimeoutMs: 10000,
			logRequests: false,
			validateEnabled: true,
			downloadEnabled: true,
			trustedDomains: {},
		};

		test('指数退避且单调递增', () => {
			const d0 = backoffDelay(config, 0);
			const d1 = backoffDelay(config, 1);
			const d2 = backoffDelay(config, 2);
			assert.ok(d0 >= 500 && d0 <= 600, `d0=${d0}`);
			assert.ok(d1 >= 1000 && d1 <= 1200, `d1=${d1}`);
			assert.ok(d2 >= 2000 && d2 <= 2400, `d2=${d2}`);
			assert.ok(d0 < d1 && d1 < d2);
		});

		test('永远不超过上限', () => {
			for (let i = 0; i < 20; i++) {
				assert.ok(backoffDelay(config, i) <= config.retryMaxDelayMs);
			}
		});
	});
});
