# MCP

MCP 管理的数据与资料入口。

- [工具组合编排](compositions/README.md)
- 当前组合清单通过 `hep mcp catalog` 或 `python3 mcp/validate_catalog.py --json` 从组合定义生成。
- [组合清单校验器](validate_catalog.py)
- [共用设计资料](docs/README.md)
- [公共测试](tests/README.md)

`manager.json` 的 v2 将服务、服务授权和分组发布凭据保存在同一文件。服务授权 `auth.type` 可为 `none`、`header`、`passwordToken` 或 `openapiSecurity`。仅 `passwordToken` 使用 `tokenResponsePath`，默认 `token`。

平台 `prepare` 读取 v2 并生成运行目录。旧安装可先执行 `hep mcp migrate --dry-run` 核对影响，再在停机升级期间执行 `hep mcp migrate`。整包升级在恢复现场状态后执行同一迁移，并保留原始配置备份。托管实例从生成的 `.local/runtime/manager.json` 装载可用目录。

服务换址时在 MCP 管理中保存原服务 ID 对应的新连接；平台将服务和分组的当前快照投影给托管实例。OpenAPI 分组通过服务 ID 与资源路径选择资源。同一路径的已发布资源链接可继续使用，读取时从当前目录解析服务地址。已保存的分组 ID 对应固定的 MCP 发布链接，修改 ID 需先删除原分组，再创建新分组。
