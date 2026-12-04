/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { FilePatternMatcher, normalizeResourceForMatching } from '../util/glob';

/** 与内置 JSON 扩展一致的 schema 设置项形状。 */
export interface SchemaSetting {
	url: string;
	fileMatch?: string[];
	folderUri?: string;
}

/** 一条 fileMatch → schema URI 的关联。 */
export interface SchemaAssociation {
	fileMatch: string[];
	uri: string;
	folderUri?: string;
}

const hasOwnProperty = Object.prototype.hasOwnProperty;

/** 稳定的对象哈希，用于给内联 schema 生成 id（对齐内置实现）。 */
function hashSchema(value: unknown): string {
	const seen = new Set<unknown>();
	const walk = (input: unknown): string => {
		if (input === null || typeof input !== 'object') {
			return JSON.stringify(input) ?? 'null';
		}
		if (seen.has(input)) {
			return '"__cycle__"';
		}
		seen.add(input);
		if (Array.isArray(input)) {
			const result = `[${input.map(walk).join(',')}]`;
			seen.delete(input);
			return result;
		}
		const keys = Object.keys(input as Record<string, unknown>).sort();
		const result = `{${keys.map(k => `${JSON.stringify(k)}:${walk((input as Record<string, unknown>)[k])}`).join(',')}}`;
		seen.delete(input);
		return result;
	};
	return createHash('sha256').update(walk(value)).digest('hex').substring(0, 16);
}

/** 把 fileMatch 里的特殊占位符替换成真实路径，规则与内置一致。 */
function normalizeContributionFileMatch(fileMatch: string[]): string[] {
	return fileMatch.map(fm => {
		if (fm.startsWith('%')) {
			return fm
				.replace(/%APP_SETTINGS_HOME%/g, '/User')
				.replace(/%MACHINE_SETTINGS_HOME%/g, '/Machine')
				.replace(/%APP_WORKSPACES_HOME%/g, '/Workspaces');
		}
		if (!/^(\w+:\/\/|\/|!)/.test(fm)) {
			return '/' + fm;
		}
		return fm;
	});
}

/**
 * 收集所有 schema 关联。
 *
 * 复刻内置 JSON 扩展的两条来源：
 * 1. 各扩展 `contributes.jsonValidation`（最常见，`package.json`、`*.schema.json` 等）；
 * 2. `contributes.jsonValidationRegistry` 指向的注册表文件（VS Code 用它下发 schemastore 全量表）。
 *
 * 两者之外还有用户设置 `json.schemas`，由 `getSchemaSettings` 单独处理——
 * 因为它需要按「用户 / 工作区 / 文件夹」三层各自解析相对路径。
 */
export class SchemaAssociationCollector implements vscode.Disposable {
	private cached: { associations: SchemaAssociation[]; settings: SchemaSetting[] } | undefined;
	/** 构建中的 promise，用于并发去重。 */
	private building: Promise<{ associations: SchemaAssociation[]; settings: SchemaSetting[] }> | undefined;
	private readonly emitter = new vscode.EventEmitter<void>();
	/** 关联集合变化（扩展安装/卸载、注册表文件变更）时触发。 */
	readonly onDidChange = this.emitter.event;
	private readonly disposables: vscode.Disposable[] = [];
	private refreshTimer: NodeJS.Timeout | undefined;

	constructor(private readonly log: { debug(msg: string): void; warn(msg: string): void }) {
		this.disposables.push(vscode.extensions.onDidChange(() => this.scheduleRefresh()));
	}

	private scheduleRefresh(): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
		}
		// 扩展变动往往是批量的，做个短延迟合并，避免连续重建关联表。
		this.refreshTimer = setTimeout(() => {
			this.refreshTimer = undefined;
			this.invalidate();
		}, 1000);
	}

	invalidate(): void {
		this.cached = undefined;
		this.emitter.fire();
	}

	/** 取扩展贡献的关联（含 registry），带缓存。 */
	async getAssociations(): Promise<SchemaAssociation[]> {
		const cached = await this.ensureCache();
		return cached.associations;
	}

	/** 取用户设置里声明的 schema，带缓存。 */
	async getSettings(): Promise<SchemaSetting[]> {
		const cached = await this.ensureCache();
		return cached.settings;
	}

	/**
	 * 关联与设置必须一起构建：两者都依赖文件系统读取与设置解析，
	 * 分开构建会产生竞态（调用方并发拿到部分结果）。
	 */
	private async ensureCache(): Promise<{ associations: SchemaAssociation[]; settings: SchemaSetting[] }> {
		if (this.cached) {
			return this.cached;
		}
		if (this.building) {
			return this.building;
		}

		this.building = (async () => {
			const associations = await this.computeAssociations();
			const settings = this.computeSettings();
			const value = { associations, settings };
			this.cached = value;
			return value;
		})();

		try {
			return await this.building;
		} finally {
			this.building = undefined;
		}
	}

	private async computeAssociations(): Promise<SchemaAssociation[]> {
		const fromExtensions = this.getExtensionAssociations();
		const fromRegistry = await this.getRegistryAssociations();
		this.log.debug(`schema 关联：扩展贡献 ${fromExtensions.length} 条，registry ${fromRegistry.length} 条`);
		return fromExtensions.concat(fromRegistry);
	}

	private getExtensionAssociations(): SchemaAssociation[] {
		const result: SchemaAssociation[] = [];
		for (const extension of vscode.extensions.all) {
			const packageJSON = extension.packageJSON;
			const jsonValidation = packageJSON?.contributes?.jsonValidation;
			if (!Array.isArray(jsonValidation)) {
				continue;
			}
			for (const entry of jsonValidation) {
				const rawFileMatch = entry?.fileMatch;
				const url = entry?.url;
				if (typeof url !== 'string') {
					continue;
				}
				const fileMatch = typeof rawFileMatch === 'string' ? [rawFileMatch] : rawFileMatch;
				if (!Array.isArray(fileMatch) || fileMatch.length === 0) {
					continue;
				}
				let uri = url;
				if (uri.startsWith('./')) {
					uri = vscode.Uri.joinPath(extension.extensionUri, uri).toString();
				}
				result.push({ fileMatch: normalizeContributionFileMatch(fileMatch), uri });
			}
		}
		return result;
	}

	private getRegistryUris(): vscode.Uri[] {
		const uris: vscode.Uri[] = [];
		for (const extension of vscode.extensions.all) {
			const registries = extension.packageJSON?.contributes?.jsonValidationRegistry;
			if (!Array.isArray(registries)) {
				continue;
			}
			for (const registry of registries) {
				if (typeof registry?.url === 'string') {
					const uri = registry.url.startsWith('./')
						? vscode.Uri.joinPath(extension.extensionUri, registry.url)
						: vscode.Uri.parse(registry.url);
					uris.push(uri);
				}
			}
		}
		return uris;
	}

	private async getRegistryAssociations(): Promise<SchemaAssociation[]> {
		const result: SchemaAssociation[] = [];
		for (const uri of this.getRegistryUris()) {
			try {
				const data = await vscode.workspace.fs.readFile(uri);
				const registry = JSON.parse(new TextDecoder().decode(data)) as {
					schemas?: { url?: string; fileMatch?: string[] }[];
				};
				if (!Array.isArray(registry?.schemas)) {
					continue;
				}
				for (const schema of registry.schemas) {
					if (typeof schema?.url === 'string'
						&& Array.isArray(schema.fileMatch)
						&& schema.fileMatch.length > 0
						&& schema.fileMatch.every(fm => typeof fm === 'string')) {
						result.push({ fileMatch: schema.fileMatch, uri: schema.url });
					}
				}
			} catch (error) {
				this.log.warn(`读取 schema registry 失败：${uri.toString()} — ${String(error)}`);
			}
		}
		return result;
	}

	/**
	 * 解析 `json.schemas` 设置。三层覆盖：用户 → 工作区 → 各文件夹，
	 * 且把 `${workspaceFolder}` 展开成实际路径，这样设置里写相对匹配也能生效。
	 */
	private computeSettings(): SchemaSetting[] {
		const settings: SchemaSetting[] = [];
		const folders = vscode.workspace.workspaceFolders ?? [];

		const collect = (
			raw: unknown,
			folderUri: string | undefined,
			settingsLocation: vscode.Uri | undefined,
			workspaceFolder: vscode.Uri | undefined,
		): void => {
			if (!Array.isArray(raw)) {
				return;
			}
			for (const item of raw) {
				const url = getSchemaId(item, settingsLocation);
				if (!url) {
					continue;
				}
				settings.push({
					url,
					fileMatch: expandWorkspaceFolder(item?.fileMatch, workspaceFolder),
					folderUri,
				});
			}
		};

		const info = vscode.workspace.getConfiguration('json', null).inspect<unknown[]>('schemas');
		if (info) {
			collect(info.globalValue, undefined, undefined, undefined);
			if (vscode.workspace.workspaceFile) {
				if (info.workspaceValue) {
					collect(info.workspaceValue, undefined, vscode.Uri.joinPath(vscode.workspace.workspaceFile, '..'), undefined);
				}
				for (const folder of folders) {
					const folderInfo = vscode.workspace.getConfiguration('json', folder.uri).inspect<unknown[]>('schemas');
					collect(folderInfo?.workspaceFolderValue, folder.uri.toString(false), folder.uri, folder.uri);
				}
			} else if (info.workspaceValue && folders.length === 1) {
				collect(info.workspaceValue, undefined, folders[0].uri, folders[0].uri);
			}
		}
		return settings;
	}

	dispose(): void {
		if (this.refreshTimer) {
			clearTimeout(this.refreshTimer);
		}
		for (const d of this.disposables) {
			d.dispose();
		}
		this.emitter.dispose();
	}
}

function getSchemaId(setting: unknown, settingsLocation?: vscode.Uri): string | undefined {
	const item = setting as { url?: unknown; schema?: { id?: string } };
	let url = typeof item?.url === 'string' ? item.url : undefined;
	if (!url) {
		if (item?.schema) {
			url = item.schema.id || `vscode://schemas/custom/${encodeURIComponent(hashSchema(item.schema))}`;
		}
	} else if (settingsLocation && (url.startsWith('.') || url.startsWith('/'))) {
		url = vscode.Uri.joinPath(settingsLocation, url).toString(false);
	}
	return url;
}

/** 把 `${workspaceFolder}` 前缀展开成真实文件夹路径（含 `!` 排除前缀）。 */
function expandWorkspaceFolder(fileMatch: unknown, workspaceFolder: vscode.Uri | undefined): string[] | undefined {
	if (!Array.isArray(fileMatch) || !workspaceFolder) {
		return Array.isArray(fileMatch) ? fileMatch as string[] : undefined;
	}
	const folderPath = escapeGlobCharacters(
		workspaceFolder.path
			.replace(/^\/[A-Z]:/, s => s.toLowerCase())
			.replace(/[#?]/g, c => `%${c.charCodeAt(0).toString(16).toUpperCase()}`)
			.replace(/\/$/, ''),
	);
	const prefix = '${workspaceFolder}/';
	return (fileMatch as unknown[]).map(fm => {
		if (typeof fm !== 'string') {
			return String(fm);
		}
		const exclusion = fm.startsWith('!') ? '!' : '';
		const pattern = fm.substring(exclusion.length);
		if (!pattern.startsWith(prefix)) {
			return fm;
		}
		return exclusion + folderPath + '/' + pattern.substring(prefix.length);
	});
}

function escapeGlobCharacters(text: string): string {
	return text.replace(/[*?{}[\],\\]/g, ch => `\\x${ch.charCodeAt(0).toString(16)}`);
}

/** 缓存的匹配器，避免每次打开文档都重编译正则。 */
const matcherCache = new Map<string, FilePatternMatcher>();

function getMatcher(fileMatch: string[], folderUri?: string): FilePatternMatcher {
	const key = `${folderUri ?? ''}\u0000${fileMatch.join('\u0000')}`;
	let matcher = matcherCache.get(key);
	if (!matcher) {
		matcher = new FilePatternMatcher(fileMatch, folderUri);
		matcherCache.set(key, matcher);
	}
	return matcher;
}

/** 判断文档是否匹配某条 fileMatch 规则（支持 `!` 排除，语义与语言服务一致）。 */
export function matchesFileMatch(documentUri: string, fileMatch: string[], folderUri?: string): boolean {
	const normalized = normalizeResourceForMatching(documentUri);
	return getMatcher(fileMatch, folderUri).matches(normalized);
}

/**
 * 收集某个文档实际涉及的 schema URI 列表（去重、去 fragment）。
 *
 * 优先级与内置一致：文档自身的 `$schema` 一旦存在，就完全忽略所有 fileMatch 关联。
 * 这也是 `package.json` 场景必须走「接管」而不是「改关联表」的原因。
 */
export function collectSchemaUrisForDocument(
	documentText: string,
	documentUri: string,
	associations: SchemaAssociation[],
	settings: SchemaSetting[],
): string[] {
	const uris = new Set<string>();

	const declared = readTopLevelSchemaUri(documentText);
	if (declared) {
		uris.add(stripUriFragment(declared));
		return [...uris];
	}

	for (const association of associations) {
		if (matchesFileMatch(documentUri, association.fileMatch, association.folderUri)) {
			uris.add(stripUriFragment(association.uri));
		}
	}
	for (const setting of settings) {
		if (setting.fileMatch && matchesFileMatch(documentUri, setting.fileMatch, setting.folderUri)) {
			uris.add(stripUriFragment(setting.url));
		}
	}

	return [...uris];
}

/** 清空匹配器缓存（扩展集合变化时调用）。 */
export function clearMatcherCache(): void {
	matcherCache.clear();
}

function stripUriFragment(uri: string): string {
	const index = uri.indexOf('#');
	return index === -1 ? uri : uri.substring(0, index);
}

/**
 * 从文本里读出顶层 `$schema`。
 *
 * 这里刻意不用完整 JSON 解析：文档正在编辑、可能暂时非法，
 * 而 `$schema` 通常就在开头，做个轻量的词法扫描足够且不会因语法错误失效。
 */
export function readTopLevelSchemaUri(text: string): string | undefined {
	// 跳过 BOM 与空白
	let i = 0;
	while (i < text.length && /\s/.test(text[i])) {
		i++;
	}
	if (text[i] !== '{') {
		return undefined;
	}
	i++;
	let depth = 1;
	while (i < text.length && depth > 0) {
		const ch = text[i];
		if (ch === '"') {
			// 读一个字符串
			const start = i + 1;
			i++;
			let value = '';
			while (i < text.length) {
				if (text[i] === '\\') {
					value += text[i] + text[i + 1];
					i += 2;
					continue;
				}
				if (text[i] === '"') {
					break;
				}
				value += text[i];
				i++;
			}
			const keyEnd = i;
			i++; // 跳过结束引号
			// 判断是否处于顶层（depth === 1）
			if (depth === 1) {
				let j = i;
				while (j < text.length && /\s/.test(text[j])) {
					j++;
				}
				if (text[j] === ':') {
					const decodedKey = decodeJsonString(value);
					j++;
					let v = j;
					while (v < text.length && /\s/.test(text[v])) {
						v++;
					}
					if (decodedKey === '$schema' && text[v] === '"') {
						let k = v + 1;
						let val = '';
						while (k < text.length) {
							if (text[k] === '\\') {
								val += text[k] + text[k + 1];
								k += 2;
								continue;
							}
							if (text[k] === '"') {
								break;
							}
							val += text[k];
							k++;
						}
						return decodeJsonString(val) || undefined;
					}
					i = v;
					continue;
				}
			}
			void start;
			void keyEnd;
			continue;
		}
		if (ch === '{' || ch === '[') {
			depth++;
		} else if (ch === '}' || ch === ']') {
			depth--;
		} else if (ch === '/' && text[i + 1] === '/') {
			while (i < text.length && text[i] !== '\n') {
				i++;
			}
		} else if (ch === '/' && text[i + 1] === '*') {
			i += 2;
			while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
				i++;
			}
			i++;
		}
		i++;
	}
	return undefined;
}

function decodeJsonString(raw: string): string {
	try {
		return JSON.parse(`"${raw}"`) as string;
	} catch {
		return raw;
	}
}

void hasOwnProperty;
