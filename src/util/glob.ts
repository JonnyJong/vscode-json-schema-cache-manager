/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *
 *  `createRegex` 复制自 vscode-json-languageservice 的 utils/glob.js
 *  （Copyright (c) Microsoft Corporation, Copyright (c) 2013 Nick Fitzgerald, MIT License）。
 *  该模块未在包的 exports 中暴露，为保证 fileMatch 语义与语言服务完全一致，
 *  这里逐行保留其行为，而不是自己实现一套近似规则。
 *--------------------------------------------------------------------------------------------*/

interface GlobOptions {
	extended?: boolean;
	globstar?: boolean;
	flags?: string;
}

export function createRegex(glob: string, opts?: GlobOptions): RegExp {
	if (typeof glob !== 'string') {
		throw new TypeError('Expected a string');
	}

	const str = String(glob);
	let reStr = '';
	const extended = opts ? !!opts.extended : false;
	const globstar = opts ? !!opts.globstar : false;
	let inGroup = false;
	const flags = opts && typeof opts.flags === 'string' ? opts.flags : '';
	let c: string;

	for (let i = 0, len = str.length; i < len; i++) {
		c = str[i];
		// 上游实现依赖 case 贯穿（例如 '?' 在非 extended 时落到 '['/'{' 分支），
		// 这是移植代码的既定行为，此处集中豁免该规则而不是逐个改写，避免语义漂移。
		switch (c) {
			case '/':
			case '$':
			case '^':
			case '+':
			case '.':
			case '(':
			case ')':
			case '=':
			case '!':
			case '|':
				reStr += '\\' + c;
				break;
			case '?':
				if (extended) {
					reStr += '.';
					break;
				}
			// falls through
			case '[':
			case ']':
				if (extended) {
					reStr += c;
					break;
				}
			// falls through
			case '{':
				if (extended) {
					inGroup = true;
					reStr += '(';
					break;
				}
			// falls through
			case '}':
				if (extended) {
					inGroup = false;
					reStr += ')';
					break;
				}
			// falls through
			case ',':
				if (inGroup) {
					reStr += '|';
					break;
				}
				reStr += '\\' + c;
				break;
			case '*': {
				const prevChar = str[i - 1];
				let starCount = 1;
				while (str[i + 1] === '*') {
					starCount++;
					i++;
				}
				const nextChar = str[i + 1];
				if (!globstar) {
					reStr += '.*';
				} else {
					const isGlobstar = starCount > 1
						&& (prevChar === '/' || prevChar === undefined || prevChar === '{' || prevChar === ',')
						&& (nextChar === '/' || nextChar === undefined || nextChar === ',' || nextChar === '}');
					if (isGlobstar) {
						if (nextChar === '/') {
							i++;
						} else if (prevChar === '/' && reStr.endsWith('\\/')) {
							reStr = reStr.substr(0, reStr.length - 2);
						}
						reStr += '((?:[^/]*(?:\\/|$))*)';
					} else {
						reStr += '([^/]*)';
					}
				}
				break;
			}
			default:
				reStr += c;
		}
	}

	if (!flags || !~flags.indexOf('g')) {
		reStr = '^' + reStr + '$';
	}
	return new RegExp(reStr, flags);
}

/**
 * 与语言服务一致的资源规范化：去掉 query / fragment，并保留未编码形式。
 * 语言服务用它来和 fileMatch 做匹配，因此我们做 UI 展示时必须用同一套规则。
 */
export function normalizeResourceForMatching(resource: string): string {
	try {
		return normalizeUriToString(resource);
	} catch {
		return resource;
	}
}

function normalizeUriToString(resource: string): string {
	// 手工等价实现 `URI.parse(resource).with({ fragment: null, query: null }).toString(true)`：
	// 去掉 `?`/`#` 之后的部分即可，且 toString(true) 表示不做百分号编码。
	const cut = resource.search(/[?#]/);
	return cut === -1 ? resource : resource.substring(0, cut);
}

const BANG = '!';
const PATH_SEP = '/';

/**
 * 一次 fileMatch 模式集合的匹配器，语义与 `vscode-json-languageservice`
 * 的 `FilePatternAssociation` 完全一致：
 * - `!` 前缀表示排除；
 * - 模式去掉前导 `/` 后，统一以 `**\/` 为前缀编译成 globstar 正则；
 * - 按顺序求值，最后一个命中的模式决定结果。
 */
export class FilePatternMatcher {
	private readonly regexps: { regexp: RegExp; include: boolean }[] = [];
	readonly folderPrefix: string | undefined;

	constructor(patterns: string[], folderUri?: string) {
		try {
			for (let patternString of patterns) {
				const include = patternString[0] !== BANG;
				if (!include) {
					patternString = patternString.substring(1);
				}
				if (patternString.length > 0) {
					if (patternString[0] === PATH_SEP) {
						patternString = patternString.substring(1);
					}
					this.regexps.push({
						regexp: createRegex('**/' + patternString, { extended: true, globstar: true }),
						include,
					});
				}
			}
			if (folderUri) {
				let normalized = normalizeResourceForMatching(folderUri);
				if (!normalized.endsWith('/')) {
					normalized = normalized + '/';
				}
				this.folderPrefix = normalized;
			}
		} catch {
			this.regexps.length = 0;
		}
	}

	/** `fileName` 应当是 `normalizeResourceForMatching(documentUri)` 的结果。 */
	matches(fileName: string): boolean {
		if (this.folderPrefix && !fileName.startsWith(this.folderPrefix)) {
			return false;
		}
		let match = false;
		for (const { regexp, include } of this.regexps) {
			if (regexp.test(fileName)) {
				match = include;
			}
		}
		return match;
	}
}
