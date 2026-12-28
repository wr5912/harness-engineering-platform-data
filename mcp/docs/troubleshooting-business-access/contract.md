# 输入、证据与执行边界

## 对象与范围

按[组合声明](../../compositions/troubleshooting-business-access/composition.json)和[流程](../../compositions/troubleshooting-business-access/flow.json)确定输入和执行版本。只读授权范围内已有证据。完整分页后核对 IP 与资产身份，指定资产必须匹配 IP。仅在有明确直接归属时归并同 IP 组件。多个独立候选须澄清，不按名称或共同上级猜测。

## 证据与报告

静态路径、候选规则、实际会话和应用可用性分别判断。只有明确故障窗口、端点、协议和服务范围一致的记录才能共同支持结论。无记录、权限不足或来源不完整时保留缺口。动作资格不等于执行授权，额外操作须在业务实例中独立确认并保留实际执行位置和回执。

`report`、`chat` 和 `details` 关联同一 Run。[共享模板](../../shared/fault-report-v3/README.md)统一报告与聊天展示。聊天节选不能替代结构化明细，打印使用已核验的报告原件。

## 恢复与验证

续跑仅限当前会话有权读取、版本与输入已冻结且连接指纹一致的终态 Run。执行状态未知时不重发，不能跨版本续跑。

按[隔离回归](../../tests/README.md#排障回归)验证后，再核对实际发布包、装载版本和业务回执。dry 不请求上游。[历史场景](scenarios.md)与[管理回执](management-receipts.json)只用于对应批次。
