# MCP 业务合同

[编排登记与发布](../compositions/README.md) · [管理助手开发方法](https://github.com/wr5912/platform-manager-dsh-home/blob/feat/PLATFORM-quasi-production-20261122/skills/mcp-composition/references/development.md)

## 操作与结果

- [策略变更](../compositions/policy-change/composition.json)与[应急动作](../compositions/emergency-action/composition.json)分别核对策略目标和执行点。预览、发布均不授予执行权。以 SOC 真实权限为准，结果未知时只回读原请求。策略生效须有同任务的设备执行和规则回读证据。
- [资产结果](asset-discovery/contract.md) · [研判报告](threat-judgement-report/contract.md) · [设备命令](xx-device-command/README.md) · [设备策略](xx-device-policy/README.md)
- [业务访问排查](troubleshooting-business-access/contract.md)与[设备离线排查](troubleshooting-device-offline/contract.md)按同次 Run 回读事实和缺口。见[隔离回归](../tests/README.md#排障回归)。

## 巡检判据

[常规巡检](../compositions/inspection-routine/composition.json)只核对指定资产的状态、基线和可达性。[深度巡检](../compositions/inspection-deep/composition.json)复用常规结果，补充已有漏洞记录。每项只执行一次，汇总按检查来源去重并保留明细。

- [基线](../compositions/inspection-baseline/composition.json)保留报告时间和适用依据。未配置、空模板、禁用、缺报告或失败均保留缺口，判断不适用须有依据。
- [可达性](../compositions/inspection-reachability/composition.json)限授权范围，路径与 ACL 分别判断。规则读取失败与确认无规则分开报告。
- [漏洞记录](../compositions/inspection-vulnerabilities/composition.json)仅汇总目标及直接子资产的已有记录，保留来源。只有完整分页为空才能报告未查到记录，不能据此断言没有漏洞。
