# 业务访问故障排查

业务访问的只读取证、端点选择与同次 Run 报告；不发起主动探测，不修改设备或配置。

- [组合定义](<../../compositions/troubleshooting-business-access/composition.json>)
- [唯一原生LFX流程](<../../compositions/troubleshooting-business-access/flow.json>)
- [Python 取证入口](../../compositions/troubleshooting-business-access/src/workflow.py)
- [只读取证、固定旧查询与阻断条件](contract.md)
- [输入、证据与执行验证边界](<contract.md>)
- [最小合同测试与研发命令](<../../tests/troubleshooting-business-access/README.md>)
- [管理保存与dry真实回执](<management-receipts.json>)

- [场景映射与源/目标独立限制](scenarios.md)：SOC232 与 SOC223 两组端点，当前部署为 223。
