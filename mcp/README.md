# MCP

MCP 管理的数据与资料入口。

- [工具组合编排](compositions/README.md)
- 当前组合清单通过 `hep mcp catalog` 或 `python3 mcp/validate_catalog.py --json` 从组合定义生成。
- [组合清单校验器](validate_catalog.py)
- [共用设计资料](docs/README.md)
- [公共测试](tests/README.md)
- [排故报告固定业务制品生成](shared/fault-report-v3/README.md)
- [巡检与排故固定报告制品](shared/security-report-acceptance/README.md)

`manager.json` 的 v2 将服务、服务授权和分组发布凭据保存在同一文件。服务授权 `auth.type` 可为 `none`、`header`、`passwordToken` 或 `openapiSecurity`。仅 `passwordToken` 使用 `tokenResponsePath`，默认 `token`。平台 `prepare` 从 v1 迁移时保留原始配置备份。托管实例从生成的 `.local/runtime/manager.json` 装载可用目录。

服务换址时在 MCP 管理中保存原服务 ID 对应的新连接；平台将服务和分组的当前快照投影给托管实例。OpenAPI 分组通过服务 ID 与资源路径选择资源。同一路径的已发布资源链接可继续使用，读取时从当前目录解析服务地址。已保存的分组 ID 对应固定的 MCP 发布链接，修改 ID 需先删除原分组，再创建新分组。


排故能力池的开关及授权管理连接登记由 [fault-capabilities.json](../config/fault-capabilities.json) 提供。这里配置协议、设备身份、已审核的只读操作和凭据引用。程序取证顺序与报告属于业务仓。

- `enabledTools` 接受 `http`、`traceroute`、`ssh`、`snmp`、`netconf` 和 `recovery`。各工具按当前排查需要选用。其中 `recovery` 必须由测试环境明确启用。
- `devices[]` 的 `ip` 关联当前已核对的资产。SSH 配置含 `platform`（`linux` 或 `h3c`）、管理地址、账号、核验过的 `hostKey`、允许的 `operations`，以及 `passwordEnv` 或 `identityFileEnv`。防火墙时钟核验后可登记 `clockOffsetMinutes`，用于区分同一次原请求。NETCONF 配置使用已验证的 SSH 主机公钥、只读凭据、`interfaceName` 和可选 `netconfPort`。
- 允许定向核对路径设备时，在 `devices[]` 记录正整数 `assetId` 并设 `allowPathPing: true`。实际路径的设备编号、地址须与授权一致。仅出现在候选片段中的设备不会因此触发发包。
- 邻居对照须在对应服务的 `sourceIps` 中列出原端，在 `comparisonIps` 中列出允许的对照端。两台设备须有独立的 `assetId` 和相同的 `network.vlan`、`gateway`、`accessDeviceId`、`policyDomain`、`egressId`。若登记了地址转换域 `network.natDomain`，两端也须相同。对照端还须 `allowComparison: true`，并与 SOC 本轮动作候选的地址及资产编号相符。缺少依据时跳过邻居，保留当前节点的独立结果。
- SNMPv3 配置含 `username`、`ifIndex`、`authProtocol`、`privacyProtocol`、`authKeyEnv` 和 `privacyKeyEnv`。采用认证和加密模式。若 SOC 有凭据引用，可在各协议的 `socCredentials` 关联 `reference` 及该设备专用只读凭据引用。
- `services[]` 以目标地址和端口匹配本次业务。可选 `sourceIps` 用于批准从实际源设备发起同一个 TCP 请求。`url`、`expectedStatus`、`expectedText` 用于批准的健康检查。仅专用测试服务允许设置 `testRecovery` 和明确的 `service` 名称。
- 实际凭据通过受管实例的凭据设置注入。这里的默认文件随环境交付，现场可按实际设备和服务补充，空目录仍可使用 SOC 和当前节点已有的公开探测能力。
