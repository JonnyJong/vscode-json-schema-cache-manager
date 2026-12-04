# 开发与维护笔记

这份文档记录实现决策、架构边界，以及**排查过程中踩过的坑**。修 bug 前请先读「已知陷阱」一节，
那里每一个条目都对应一次真实的误判，重复排查代价很高。

## 架构总览

```
src/
├── extension.ts              入口：装配依赖、注册命令、配置热更新
├── util/
│   ├── config.ts             配置快照（ResolvedConfig）、退避计算
│   ├── glob.ts               fileMatch 匹配（移植自语言服务，语义必须一致）
│   ├── trust.ts              可信域名校验（移植自内置扩展）
│   ├── hash.ts               URI/时长/字节格式化
│   └── logger.ts             基于 LogOutputChannel 的日志
├── cache/store.ts            磁盘缓存：正文 + 索引、原子写
├── fetch/http.ts             条件请求、重定向、重试
├── schema/
│   ├── associations.ts       收集 schema 关联（jsonValidation / registry / json.schemas）
│   ├── provider.ts           ★ 核心：加载策略、状态机、缓存决策
│   └── service.ts            封装 vscode-json-languageservice，产出诊断
├── ui/
│   ├── diagnostics.ts        诊断推送与热刷新
│   └── statusBar.ts          状态栏与悬停列表
└── commands/index.ts         命令实现
```

### 数据流

```
用户打开 JSON 文档
  → DiagnosticsController 监听变更
  → SchemaAssociationCollector 得出文档涉及的 schema URI 列表
  → JsonLanguageServiceHost.computeDiagnostics()
      → 语言服务按需请求 schema 内容
      → SchemaContentProvider.resolve(uri)      ← 唯一的网络与缓存入口
          → SchemaCache（读/写磁盘）
          → SchemaFetcher（条件请求 + 重试）
      → 语言服务返回诊断
  → 推送到 DiagnosticCollection
```

**关键边界**：`SchemaContentProvider.resolve()` 是**所有** schema 内容的唯一入口，
包括语言服务解析 `$ref` 时对内外部文档的请求。任何绕过它的取数都会脱离缓存与重试，
这是设计上要守住的一点。

## 核心决策与理由

### 为什么必须「完全接管」而不是旁路增强

`$schema` 字段的优先级**高于所有 fileMatch 关联**（语言服务的 `getSchemaForResource`
先看文档里的 `$schema`，命中就直接用该 URI）。因此对 `package.json` 这类靠 `$schema`
的文档，改关联表是无效的——想让它走缓存，只能替换整条加载链路。

### 为什么用 `configurationDefaults` 关掉 `json.validate.enable`

内置 JSON 扩展和本扩展都会产出诊断，不关掉会重复报错。
`jsonSchemaCache.validate.enable` 是**本扩展自己的**开关，与前者是两个不同的东西，不要合并：

- `json.validate.enable`：压制内置扩展，默认关；
- `jsonSchemaCache.validate.enable`：控制本扩展是否校验，默认开。

曾因为让本扩展也读 `json.validate.enable`，结果把自己一起关掉了——症状是**完全没有诊断**。

### 为什么用 esbuild 而不是 tsc

`vscode-json-languageservice` 是 **ESM-only** 包，tsc 直接输出 CommonJS 会因 `require`
加载 ESM 而失败。esbuild 负责打包成 CJS；tsc 只用于 `--noEmit` 类型检查。

**注意**：esbuild 只转译、**不做类型检查**。类型错误不会在 watch 时暴露，
所以 `pnpm run typecheck` 或 `build: once` 是必要的。

## 已知陷阱（都真实踩过）

### 1. `request-light` 会把网络故障伪装成 404

网络层失败（DNS、连接拒绝、超时、TLS）时它返回 `status: 404`，
且 `responseText` 形如 `Unable to connect to <url>. Error: ...`。

若按真实 404 处理会被判为**不可重试**，导致瞬时故障被误报成「资源不存在」。
`toFetchError()` 里用 `/Unable to (connect|access) to /` 识别这类伪装。

### 2. `vscode://` schema 必须用 `workspace.fs.readFile`

这类 schema 由内部文件系统提供者动态生成，不是真实文件。
`workspace.openTextDocument` 会抛 `EntryNotFound`。内置扩展用的就是 `fs.readFile`。

### 3. `vscode://` schema 存在启动时序问题

`vscode://schemas/settings/configurationDefaults` 由主进程配置服务注册，
**启动初期读不到，几秒后才可读**（实测：立即读 → EntryNotFound；3 秒后 → 1.25 MB）。

它被 `vscode://schemas/vscode-extensions`（`package.json` 用的 schema）通过 `$ref` 引用，
所以必须重试，否则 `package.json` 上会残留一条永远消不掉的警告。
`readVscodeSchemaWithRetry()` 处理这一点。

### 4. 缺少 `workspaceContext` 会让相对路径 `$ref`/`$schema` 解析错乱

不传时，语言服务会把相对路径解析成 `file:///./xxx` 这类无效地址，
表现为「无法读取文件 '/xxx'」的**假错误**。必须提供 `resolveRelativePath`。

### 5. 安全校验要覆盖所有取数路径

`resolve()` 和 `refresh()` 都必须调用 `checkBlocked()`。
曾经只有前者有校验，导致「关闭下载开关」或「域名不可信」时，
点一下刷新按钮仍能向任意地址发请求。

### 6. 失败状态容易被「粘住」

语言服务会按 URI 缓存失败的 promise，本扩展早期也把本地读取失败永久记住。
症状是**修好之后仍然报错，点重载/清缓存都无效**。
改配置或用例时留意：失败是否应该被长期缓存。

### 7. 测试之间会通过设置互相污染

不同 suite 会改 `json.schemaDownload.enable`、`json.schemas` 等。
依赖网络的 suite 必须在 `setup` 里显式声明其前置条件，不要依赖其它用例留下的状态。
另外 `--extensions-dir` 为空会让第三方扩展贡献的 schema 关联全部缺失，
掩盖相关问题；可用 `VSCODE_TEST_EXTENSIONS_DIR` 挂载真实扩展目录复现。

### 8. `fileMatch` 语义必须与语言服务完全一致

`util/glob.ts` 里的 `createRegex` 是**逐行移植**的，不要"优化"它。
语言服务内部的 `FilePatternAssociation` 会统一加 `**/` 前缀并对 `!` 取反，
移植时保留了这一行为；自行实现近似规则会导致 UI 显示的关联与实际生效的不一致。

## 测试

```bash
pnpm test                 # 真实 VS Code 宿主中跑全部用例
./scripts/run-tests.sh    # 同上，附带本机受限环境的绕行处理
```

`scripts/run-tests.sh` 绕开的环境限制（与扩展代码无关）：

- `/run/user/1000` 只读 → 重定向 `XDG_RUNTIME_DIR` 等目录到工作区
- `XDG_SESSION_TYPE=wayland` 但无 Wayland 显示 → 强制 X11（`--ozone-platform=x11`）
- 默认用户数据目录不可写 → 指定 `--user-data-dir` / `--extensions-dir`

用例分布：

| 文件 | 覆盖 |
| --- | --- |
| `logic.test.ts` | fileMatch 匹配、`$schema` 解析、退避计算（纯函数） |
| `schema-cache.test.ts` | 诊断产生、断网命中缓存、上游更新热刷新 |
| `grace-period.test.ts` | 宽限期的三种情形、无缓存失败必须上报 |
| `ref-resolution.test.ts` | `$ref` 递归引用走缓存、断网后仍可用 |
| `vscode-schemas.test.ts` | `vscode://` 内置 schema 的时序与假警告 |
| `download-toggle.test.ts` | 下载开关与可信域名的策略生效 |
| `extension.test.ts` | 激活、命令注册、`configurationDefaults` 生效 |

**写测试的注意点**：

- 不要断言「缓存总数为 0」这类全局量，其它用例可能并发写入；断言具体 URL 是否入缓存。
- 依赖网络时序的用例不要依赖默认重试参数（默认退避累计可达数十秒），在用例内显式调小。
- 新增守护某修复的用例时，**先反向验证**：临时撤掉修复，确认用例真的失败，否则它可能是空转。

## 调试

打开 `jsonSchemaCache.logRequests` 可看到每个 URL 的请求、条件头、304 命中与重试。
命令 `JSON Schema 缓存: 输出所有缓存状态和信息` 会把完整缓存报告写入输出面板。

缓存位置：

```
<globalStorage>/schemas/<sha256(uri)>.json   # 正文
<globalStorage>/index.json                   # 元数据索引
```

正文与索引分离，索引损坏可重建；写入用「临时文件 + rename」保证原子性。

## 发布

```bash
pnpm run build:prod        # 生产构建（压缩、无 sourcemap）
pnpm run typecheck         # 类型检查（esbuild 不做）
npx vsce package           # 产出 .vsix
```
