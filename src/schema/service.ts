/*---------------------------------------------------------------------------------------------
 *  Copyright (c) json-schema-cache-manager contributors.
 *  Licensed under the MIT License.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import {
	getLanguageService,
	type LanguageService,
	type JSONDocument,
	type DocumentLanguageSettings,
	type LanguageSettings,
	type SchemaConfiguration,
	type Diagnostic as LspDiagnostic,
} from 'vscode-json-languageservice';
import { TextDocument } from 'vscode-languageserver-textdocument';
import type { SchemaContentProvider } from './provider';
import type { SchemaAssociation, SchemaSetting } from './associations';
import type { Logger } from '../util/logger';

export interface JsonDiagnosticResult {
	uri: string;
	version: number;
	diagnostics: vscode.Diagnostic[];
	/** 结果是否可能因 schema 仍在加载而不完整（后台完成后会再刷一次）。 */
	provisional: boolean;
}

export interface AssociationSource {
	getAssociations(): Promise<SchemaAssociation[]>;
	getSettings(): Promise<SchemaSetting[]>;
}

/** 已解析文档的缓存项，按「URI + 版本」失效。 */
interface ParsedDocument {
	version: number;
	text: string;
	document: JSONDocument;
}

function toLspDocument(document: vscode.TextDocument): TextDocument {
	return TextDocument.create(
		document.uri.toString(),
		document.languageId,
		document.version,
		document.getText(),
	);
}

function toSeverity(severity: LspDiagnostic['severity']): vscode.DiagnosticSeverity {
	switch (severity) {
		case 1: return vscode.DiagnosticSeverity.Error;
		case 2: return vscode.DiagnosticSeverity.Warning;
		case 3: return vscode.DiagnosticSeverity.Information;
		case 4: return vscode.DiagnosticSeverity.Hint;
		default: return vscode.DiagnosticSeverity.Warning;
	}
}

/**
 * JSON 校验内核。
 *
 * 职责边界：只做「文档 → 诊断」的纯计算，不关心缓存、网络与 UI；
 * schema 内容由注入的 `SchemaContentProvider` 统一提供。
 * 因此热刷新只需重算诊断，无需重建服务或重开文档。
 */
export class JsonLanguageServiceHost implements vscode.Disposable {
	private readonly service: LanguageService;
	private readonly parsed = new Map<string, ParsedDocument>();
	private readonly documentSchemas = new Map<string, string[]>();

	constructor(
		private readonly provider: SchemaContentProvider,
		private readonly associations: AssociationSource,
		private readonly log: Logger,
	) {
		this.service = getLanguageService({
			// 所有 schema 内容（含 $ref 递归引用到的外部文档）都必须经过 provider，
			// 这样它们才会命中缓存、走条件请求与重试，而不是被语言服务直接读取。
			schemaRequestService: async (uri: string) => {
				const resolved = await this.provider.resolve(uri);
				if (!resolved) {
					// 抛错会被语言服务转成「Unable to load schema ...」诊断，正是期望行为。
					throw new Error(`无法提供 schema：${uri}`);
				}
				return resolved.content;
			},
			// 必需：缺少它时，语言服务无法把相对路径的 `$schema` / `$ref`
			// 解析成正确的绝对 URI，会退化成 `file:///./xxx` 这类无效地址
			// （表现为「无法读取文件 '/xxx'」的假错误）。
			workspaceContext: {
				resolveRelativePath: (relativePath: string, resource: string): string => {
					try {
						return new URL(relativePath, resource).toString();
					} catch {
						// resource 本身不是合法 URL 时保持原样，交给上层报错。
						return relativePath;
					}
				},
			},
		});
	}

	/** 计算某文档的诊断。 */
	async computeDiagnostics(document: vscode.TextDocument, schemaUris: string[]): Promise<JsonDiagnosticResult> {
		const uri = document.uri.toString();
		this.documentSchemas.set(uri, schemaUris);

		const lspDocument = toLspDocument(document);
		const jsonDocument = this.getParsedDocument(lspDocument);

		const settings = await this.buildSettings();
		this.service.configure(settings);

		const diagnostics = await this.service.doValidation(
			lspDocument,
			jsonDocument,
			this.buildDocumentSettings(document),
		);

		const provisional = this.provider
			.getStatuses(schemaUris)
			.some(status => status.loading);

		return {
			uri,
			version: document.version,
			diagnostics: diagnostics.map(toVSCodeDiagnostic),
			provisional,
		};
	}

	/** 复用已解析文档，仅当版本或文本变化时重新解析。 */
	private getParsedDocument(document: TextDocument): JSONDocument {
		const cached = this.parsed.get(document.uri);
		if (cached && cached.version === document.version) {
			return cached.document;
		}
		const parsedDocument = this.service.parseJSONDocument(document);
		void cached?.text;
		this.parsed.set(document.uri, {
			version: document.version,
			text: document.getText(),
			document: parsedDocument,
		});
		return parsedDocument;
	}

	/** 文档关闭时释放缓存，避免长时间编辑积累内存。 */
	forgetDocument(uri: string): void {
		this.parsed.delete(uri);
		this.documentSchemas.delete(uri);
	}

	getDocumentSchemas(uri: string): string[] {
		return this.documentSchemas.get(uri) ?? [];
	}

	/**
	 * 组装 `LanguageSettings`：把扩展贡献的关联与用户设置合并。
	 * 这样接管后与内置扩展看到的 schema 集合保持一致。
	 */
	private async buildSettings(): Promise<LanguageSettings> {
		const [associations, userSettings] = await Promise.all([
			this.associations.getAssociations(),
			this.associations.getSettings(),
		]);

		const schemas: SchemaConfiguration[] = [];
		for (const association of associations) {
			schemas.push({
				uri: association.uri,
				fileMatch: association.fileMatch,
				folderUri: association.folderUri,
			});
		}
		for (const setting of userSettings) {
			schemas.push({
				uri: setting.url,
				fileMatch: setting.fileMatch,
				folderUri: setting.folderUri,
			});
		}

		return {
			// 使用本扩展自己的开关：`json.validate.enable` 已被我们默认关闭以压制内置校验。
			validate: vscode.workspace.getConfiguration('jsonSchemaCache').get<boolean>('validate.enable', true),
			allowComments: true,
			schemas,
		};
	}

	private buildDocumentSettings(document: vscode.TextDocument): DocumentLanguageSettings {
		const jsonConfig = vscode.workspace.getConfiguration('json');
		const isJsonc = document.languageId === 'jsonc';
		return {
			comments: isJsonc ? 'ignore' : (jsonConfig.get<'error' | 'warning' | 'ignore'>('validate.comments') ?? 'error'),
			trailingCommas: isJsonc ? 'warning' : (jsonConfig.get<'error' | 'warning' | 'ignore'>('validate.trailingCommas') ?? 'error'),
			schemaValidation: jsonConfig.get<'error' | 'warning' | 'ignore'>('validate.schemaValidation'),
			// schema 加载失败按警告上报，与内置默认一致，避免整份文档变红。
			schemaRequest: jsonConfig.get<'error' | 'warning' | 'ignore'>('validate.schemaRequest') ?? 'warning',
		};
	}

	/** 令某 schema 的解析缓存失效，下次校验会重新向 provider 取内容。 */
	resetSchema(uri: string): void {
		try {
			this.service.resetSchema(uri);
		} catch (error) {
			this.log.warn(`重置 schema 解析缓存失败：${uri} — ${String(error)}`);
		}
	}

	dispose(): void {
		this.parsed.clear();
		this.documentSchemas.clear();
	}
}

function toVSCodeDiagnostic(diagnostic: LspDiagnostic): vscode.Diagnostic {
	const range = new vscode.Range(
		diagnostic.range.start.line,
		diagnostic.range.start.character,
		diagnostic.range.end.line,
		diagnostic.range.end.character,
	);
	const message = typeof diagnostic.message === 'string'
		? diagnostic.message
		: diagnostic.message.value;
	const result = new vscode.Diagnostic(range, message, toSeverity(diagnostic.severity));
	result.source = diagnostic.source;
	if (diagnostic.code !== undefined) {
		result.code = typeof diagnostic.code === 'number' || typeof diagnostic.code === 'string'
			? diagnostic.code
			: String(diagnostic.code);
	}
	if (diagnostic.relatedInformation) {
		result.relatedInformation = diagnostic.relatedInformation.map(info => new vscode.DiagnosticRelatedInformation(
			new vscode.Location(
				vscode.Uri.parse(info.location.uri),
				new vscode.Range(
					info.location.range.start.line,
					info.location.range.start.character,
					info.location.range.end.line,
					info.location.range.end.character,
				),
			),
			info.message,
		));
	}
	return result;
}
