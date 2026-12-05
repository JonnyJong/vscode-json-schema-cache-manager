# JSON Schema Cache Manager

一个让 JSON Schema **在网络差或完全离线时依然可用**的 VS Code 扩展。

它接管 VS Code 内置 JSON 扩展的 schema 加载链路，提供持久化磁盘缓存、条件请求
（ETag / Last-Modified）、失败自动重试，以及**不关闭标签页的 schema 热刷新**。

## 为什么需要它

VS Code 内置的 JSON 扩展其实已经有一层 schema 缓存，但相当有限：

- 缓存 memento 里**只记录 ETag**，不记录 `Last-Modified`；
- 48 小时「免请求」的优化**只对 schemastore 域名生效**，其他源每次打开文档都会重新拉取；
- 请求失败后，失败的 promise 会被服务器按 URI 永久缓存，**不会自动重试**——
  网络抖一下，这个 schema 在你整个会话期间就废了，只有关掉标签页或重启窗口才能恢复。

本扩展把这段逻辑整体替换为自己的实现，因此上述限制都不再存在。

## 工作原理

### 加载策略：stale-while-revalidate

打开文档时**仍然照常发请求**（带条件请求头），并与一个可配置的宽限期竞速：

| 情形 | 行为 |
| --- | --- |
| 响应在宽限期内返回 | 直接按结果处理：200 更新缓存并使用新内容，304 使用缓存 |
| 超过宽限期，且有缓存 | **先返回缓存**让校验立刻可用；响应抵达后再处理：200 更新并热刷新诊断，失败则继续用旧缓存 |
| 超过宽限期，且无缓存 | 只能等待请求结果 |
| 宽限期为 `0` | 有缓存时立即返回缓存，响应完全在后台处理 |

这带来一个直接好处：**缓存过期不等于不可用**。过期的缓存依然会作为离线兜底参与校验。

### 热刷新

schema 内容更新后，插件会让语言服务的 schema 解析缓存失效，并重新计算所有正在使用
该 schema 的文档诊断——全程**不需要关闭或重开标签页**。

### 失败重试

网络错误、超时、HTTP 5xx / 408 / 429 会按指数退避自动重试；
其余 4xx 直接失败（重试没有意义）。失败时会区分两种结果：

- 有缓存 → 退回缓存继续工作，状态栏显示「加载失败（使用缓存）」
- 无缓存 → 明确上报 schema 加载失败，避免静默放行让用户误以为文档合法

### 与内置扩展的关系

本扩展通过 `configurationDefaults` 把 `json.validate.enable` 的默认值设为 `false`，
以关闭内置 JSON 扩展的诊断，避免重复报错。

> 如果你曾在设置里**显式**把 `json.validate.enable` 设为 `true`，它会覆盖上述默认值，
> 从而出现两套诊断。此时扩展启动会提示并可直接一键关闭内置校验。

## 设置项

所有设置都在 `jsonSchemaCache.*` 下。安全相关的开关**直接复用内置设置**，
不另起一套：`json.schemaDownload.enable`、`json.schemaDownload.trustedDomains`。

| 设置 | 默认值 | 说明 |
| --- | --- | --- |
| `cacheTtlHours` | `720` | 缓存有效期（小时），`0` 表示永不过期 |
| `gracePeriodMs` | `1000` | 宽限期（毫秒），`0` 表示立即用缓存、纯后台刷新 |
| `maxRetries` | `3` | 失败重试次数（不含首次） |
| `retryInitialDelayMs` | `500` | 首次重试等待时间 |
| `retryBackoffFactor` | `2` | 退避倍数 |
| `retryMaxDelayMs` | `15000` | 单次重试等待上限 |
| `requestTimeoutMs` | `10000` | 单次请求超时 |
| `statusBar.enable` | `true` | 是否显示状态栏项 |
| `validate.enable` | `true` | 本扩展是否提供校验 |
| `logRequests` | `false` | 输出详细请求日志 |

> 注意 `validate.enable` 与 `json.validate.enable` 是两个不同的开关：
> 后者用于压制内置扩展，前者控制本扩展自己。

## 状态栏

**只在当前文件确实需要加载 schema 时出现**，显示在右侧，使用内置 codicon 且不着色：

| 图标 | 含义 |
| --- | --- |
| `$(check)` | 全部最新 |
| `$(sync~spin)` | 更新中 |
| `$(warning)` | 部分或全部加载失败，但有缓存兜底 |
| `$(error)` | 部分或全部加载失败，且无缓存 |

鼠标悬停会列出该文件涉及的所有 schema 及其状态，**每一行右侧有刷新按钮**，
底部有「全部刷新」与「清空缓存」。

## 命令

| 命令 | 说明 |
| --- | --- |
| `JSON Schema 缓存: 全部刷新` | 刷新当前文件涉及的所有 schema |
| `JSON Schema 缓存: 刷新指定缓存（多选）` | 从缓存列表中多选刷新 |
| `JSON Schema 缓存: 清空缓存` | 删除全部缓存（带确认） |
| `JSON Schema 缓存: 清理指定缓存` | 从缓存列表中多选清理 |
| `JSON Schema 缓存: 输出所有缓存状态和信息` | 把完整缓存报告写入输出面板 |

## 缓存位置

```
<globalStorage>/schemas/<sha256(uri)>.json   # schema 正文
<globalStorage>/index.json                   # 元数据索引
```

正文与索引分离，索引损坏可重建；写入使用「临时文件 + rename」保证原子性，
避免 VS Code 异常退出时留下半截 JSON。

## 已知限制

- 本扩展接管的是**诊断**。内置 JSON 扩展的补全、悬停等功能仍由它自己提供，
  因此这些功能在完全离线且它自身缓存未命中时，仍可能拿不到 schema。
- 只对 `http` / `https` 的 schema 做持久化缓存。`$ref` 引用到的远程文档同样走缓存；
  `vscode://` 内置 schema 与 `file://` 本地文件按需读取（本地文件本身就是持久的）。
- `vscode://schemas/settings/configurationDefaults` 这类由主进程注册的 schema，
  在 VS Code 启动初期可能尚未就绪。本扩展会做短暂重试，但仍存在极小概率读到空内容。

## 安装

从 `.vsix` 安装：

```bash
code --install-extension json-schema-cache-manager-0.0.1.vsix
```

## 开发

```bash
pnpm install
pnpm run watch        # 增量构建（esbuild）
pnpm run typecheck    # 仅类型检查（esbuild 不做类型检查）
pnpm run lint
pnpm test             # 在真实 VS Code 宿主中跑集成测试
pnpm run package      # 生产构建并打包成 .vsix
```

`vscode-json-languageservice` 是 ESM-only 的包，因此构建使用 esbuild 打包为 CJS，
而不是 `tsc` 直接输出。测试用 `scripts/run-tests.sh` 启动，它会重定向若干 XDG 目录并
强制使用 X11——这是为在无 Wayland、且 `/run` 只读的受限环境中运行所必需的。

更多实现细节、设计取舍以及**排查时踩过的坑**，见 [DEVELOPMENT.md](DEVELOPMENT.md)。
