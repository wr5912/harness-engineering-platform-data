# MCP

MCP 管理的数据与资料入口。

- [工具组合编排](compositions/README.md)
- 当前组合清单通过 `hep mcp catalog` 或 `node mcp/validate-catalog.mts --json` 从组合定义生成。
- [组合清单校验器](validate-catalog.mts)
- [共用设计资料](docs/README.md)
- [公共测试](tests/README.md)
- [排故报告固定业务制品生成](shared/fault-report-v3/README.md)
- [巡检与排故固定报告制品](shared/security-report-acceptance/README.md)

安全运营扩展在 `extensions/security-operations/src/` 维护 SOC 调度、诊断提议、受控诊断和巡检适配。当前组合从 [`workflow-imports.json`](extensions/security-operations/workflow-imports.json) 解析具名 TypeScript 文件。业务 Schema 与报告渲染通过工作区登记的业务导出取得。已冻结版本从自己的制品回读。

MCP 域切换前，`manager.json` v2 保存服务、服务授权、分组及发布凭据。启用 `HEP_MCP_PG_ENABLED` 后，服务、服务授权和分组发布凭据由 PostgreSQL 保存，通过平台管理入口更新。`manager.json` 继续维护分组定义，组合仍归 `compositions/`。服务授权 `auth.type` 可为 `none`、`header`、`passwordToken` 或 `openapiSecurity`。仅 `passwordToken` 使用 `tokenResponsePath`，默认 `token`。

旧文件格式用 `hep mcp migrate --dry-run` 预览，再在停机升级期间执行 `hep mcp migrate`。用 `hep data reconcile mcp --authority --json` 只读查看当前配置选择的登记、凭据和分组权威，以及本地运行投影的可读状态。PostgreSQL 域切换、对账与恢复使用程序仓[存储合同](../../../harness-engineering-platform/docs/platform-design/03_存储架构与数据契约.md)，已有 PostgreSQL 权威时用 `hep data reconcile mcp --json` 核对。`.hep/state/cache/mcp-authority.json` 是数据根内与宿主及工作区绑定的投影。平台生成 `.hep/state/mcp/runtime/manager.json` 供托管实例读取。恢复数据库后由平台刷新投影。

外部服务换址时在 MCP 管理中保存原服务 ID 对应的新连接。平台来源与分组的公开出口从当前平台入口生成。已登记的上游地址保持原值，用于连接、编辑和对账。托管实例读取生成的目录。OpenAPI 分组通过服务 ID 与资源路径选择资源，同一路径的已发布资源链接从当前目录解析。已保存的分组 ID 对应固定的 MCP 发布链接，修改 ID 需先删除原分组，再创建新分组。
