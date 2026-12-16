# 策略变更

按已明确的策略意图连续办理真实预览、草稿及授权下发，按 AISOC 原任务核对结果。

- [工具定义与连接](../../compositions/policy-change/composition.json)
- [可执行流程与画布](../../compositions/policy-change/flow.json)
- [输入与设备字段合同](../../compositions/policy-change/src/policy_input.py)
- [审批和原任务回读证据](../../compositions/policy-change/src/policy_approval.py)
- [编排节点](../../compositions/policy-change/src/policy_workflow.py)
- [风险确认与审批下发回归](../../tests/policy-change/risk-confirmation.test.mjs)

发布和只读预览不触发审批或下发。真实审批权限以 SOC 为准，设备是否生效以同一任务的执行和回读证据为准。
