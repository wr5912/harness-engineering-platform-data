# 策略变更

按已明确的策略意图连续办理真实预览、草稿及授权下发，按 AISOC 原任务核对结果。

- [工具定义与连接](../composition.json)
- [可执行流程与画布](../flow.json)
- [节点实现](../src/index.ts)
- [原审批待办与设备回读证据](../src/approval-evidence.ts)
- [原待办审批节点](../src/confirmed-approval.ts)
- [风险确认与审批下发回归](../tests/risk-confirmation.test.mjs)

发布和只读预览不触发审批或下发。真实审批权限以 SOC 为准，设备是否生效以同一任务的执行和回读证据为准。
