# 业务访问故障排查

业务访问的只读取证、端点选择与同次 Run 报告；不发起主动探测，不修改设备或配置。

- [组合定义](<../../compositions/troubleshooting-business-access/composition.json>)
- [唯一原生LFX流程](<../../compositions/troubleshooting-business-access/flow.json>)
- [包内TS组件](<../../compositions/troubleshooting-business-access/src/index.ts>)
- [V1 单一工具清单（含阶段 A 启停）](<../../compositions/troubleshooting-business-access/src/tool-pool-v1.ts>)
- [输入、证据与执行验证边界](<contract.md>)
- [最小合同测试与研发命令](<../../compositions/troubleshooting-business-access/tests/README.md>)
- [管理保存与dry真实回执](<management-receipts.json>)

- [场景映射与源/目标独立限制](scenarios.md)：SOC232 与 SOC223 两组端点，当前部署为 223。
