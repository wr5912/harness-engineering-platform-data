# MCP 管理

- [当前编排与发布合同](compositions/README.md) · [设计及接口](docs/README.md) · [离线校验](tests/README.md)
- [排故模板](shared/fault-report-v3/README.md) · [巡检与排故报告](shared/security-report-acceptance/README.md)
- [安全运营扩展](extensions/security-operations/workflow-imports.json) · [扩展回归](extensions/security-operations/tests/README.md)

## 登记与授权

管理页面与助手经平台接口操作。宿主按工作区配置选择服务登记权威。切换前由 `manager.json` 保存登记，切换后服务、授权及分组发布凭据由 PostgreSQL 管理，分组定义仍由本仓维护。实例使用平台生成的运行目录。数据库恢复后由平台刷新投影。

从程序仓通过 `hep data reconcile mcp --authority --json` 核对当前权威与投影可读性。域切换、对账与恢复见[存储合同](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/docs/platform-design/03_存储架构与数据契约.md)。

上游换址时保留服务 ID，在 MCP 管理页修改连接。平台按当前入口生成分组链接，分组 ID 变更需要重建分组并核对消费方。OpenAPI 资源由服务 ID 和资源路径定位。
