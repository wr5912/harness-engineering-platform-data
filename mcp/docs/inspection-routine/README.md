# 常规巡检（inspection-routine）

只核对指定资产的状态、基线和可达性。状态取自本次资产结果，另外两项通过公开合同复用固定子组合。每类检查执行一次，作为子组合调用时范围不变。

一项失败时继续其余独立检查，汇总保留各项失败和未知。常规巡检不包含漏洞检查、新扫描或主动探测。

- [调用与依赖定义](../../compositions/inspection-routine/composition.json)
- [原生执行流程](../../compositions/inspection-routine/flow.json)
- [Python 业务组件](../../compositions/inspection-routine/src/routine.py)
- [冻结范围](../../shared/inspection/scope.py)和[巡检报告](../../shared/inspection/report.py)
