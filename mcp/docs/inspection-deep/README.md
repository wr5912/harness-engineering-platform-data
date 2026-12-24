# 深度巡检（inspection-deep）

按公开合同复用固定的常规巡检和已有漏洞检查。常规巡检只执行一次，汇总和明细分别展示，按检查来源去重。漏洞数据取自已有记录，不启动新扫描。

一项失败时继续独立检查，保留失败、不完整和未知结果。综合结论受实际覆盖范围和数据完整性限制。

- [调用与依赖定义](../../compositions/inspection-deep/composition.json)
- [原生执行流程](../../compositions/inspection-deep/flow.json)
- [Python 业务组件](../../compositions/inspection-deep/src/deep.py)
