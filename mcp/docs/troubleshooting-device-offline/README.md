# 设备不在线排查

唯一资产的只读取证与明确缺口；管理原子不可用时不触发采集链，不主动探测、不修复。执行完成与设备故障已定位分别判断，缺少外部原子时保留 incomplete。

- [草稿定义与连接](<../../compositions/troubleshooting-device-offline/composition.json>)
- [唯一原生LFX流程](<../../compositions/troubleshooting-device-offline/flow.json>)
- [包内TS组件与输入Schema](<../../compositions/troubleshooting-device-offline/src/index.ts>)
- [输入、证据与执行边界](<contract.md>)
- [管理保存与dry真实回执](<management-receipts.json>)
- [组件与静态合同测试](<../../compositions/troubleshooting-device-offline/tests/README.md>)
