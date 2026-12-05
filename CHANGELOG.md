# 变更记录

## 0.0.2

元数据与打包完善，无功能变更。

- 补充 `repository` / `bugs` / `homepage` 字段，指向 GitHub 仓库，
  打包不再需要 `--allow-missing-repository` 等绕过参数
- README 中的文档链接恢复为相对链接（仓库已存在，可正常跳转）
- 版本号从 0.0.1 递增至 0.0.2，与内容变化对应

## 0.0.1

初始版本。

### 功能

- 接管 JSON 校验，替代内置 JSON 扩展的 schema 加载链路
- 磁盘缓存：ETag / Last-Modified 条件请求、重定向跟随、原子写入
- `$ref` 递归引用的外部 schema 同样纳入缓存与重试
- stale-while-revalidate 加载策略，宽限期可配置（`0` 表示立即用缓存）
- 失败按指数退避自动重试（5xx / 408 / 429 / 网络错误）
- schema 更新后热刷新诊断，无需关闭标签页
- 状态栏状态指示 + 悬停列表（逐项刷新 / 全部刷新）
- 命令：清空缓存、全部刷新、清理指定缓存、刷新指定缓存、输出缓存报告
- 安全策略复用 `json.schemaDownload.*`，覆盖自动加载与手动刷新两条路径

### 修复记录

- **手动刷新绕过安全策略**：`refresh()` 曾未做 `checkBlocked()` 校验，
  在关闭下载或域名不可信时仍可发请求
- **`request-light` 把网络故障伪装成 404**：导致瞬时故障被判为不可重试，
  误报成「资源不存在」
- **缺少 `workspaceContext`**：相对路径的 `$schema`/`$ref` 被解析成
  `file:///./xxx`，产生「无法读取文件」的假警告
- **`vscode://` schema 读取方式错误**：应使用 `workspace.fs.readFile`
  而非 `openTextDocument`
- **`vscode://` schema 的启动时序**：`configurationDefaults` 在启动初期
  尚未注册，读取失败被永久缓存后无法恢复；改为短暂重试
- **刚打开文件时「全部刷新」静默失效**：原先复用诊断缓存的 schema 集合，
  首次诊断完成前为空数组
- **F5 卡在 preLaunchTask**：`$tsc-watch` 匹配不上 esbuild 的输出格式，
  改用自定义 problemMatcher
