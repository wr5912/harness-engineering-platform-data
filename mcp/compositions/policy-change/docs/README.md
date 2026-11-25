# 策略变更

按已明确的策略意图连续办理真实预览、草稿及授权下发，按 AISOC 原任务核对结果。

- [工具定义与连接](../composition.json)
- [可执行流程与画布](../flow.json)
- [节点实现](../src/index.ts)
- [原审批待办与设备回读证据](../src/approval-evidence.ts)
- [受控审批节点](../src/confirmed-approval.ts)
- [风险确认与受控执行回归](../tests/risk-confirmation.test.mjs)

受控审批分支尚未接入平台授权服务，不发布、不用于真实写入。
