# 策略变更

按已明确的策略意图连续办理真实预览、草稿及授权下发，按 AISOC 原任务核对结果。

- [工具定义与连接](../../compositions/policy-change/composition.json)
- [可执行流程与画布](../../compositions/policy-change/flow.json)
- [节点实现](../../compositions/policy-change/src/index.ts)
- [原审批待办与设备回读证据](../../compositions/policy-change/src/approval-evidence.ts)
- [原待办审批节点](../../compositions/policy-change/src/confirmed-approval.ts)
- [风险确认与审批下发回归](../../compositions/policy-change/tests/risk-confirmation.test.mjs)

发布和只读预览不触发审批或下发。真实审批权限以 SOC 为准，设备是否生效以同一任务的执行和回读证据为准。
