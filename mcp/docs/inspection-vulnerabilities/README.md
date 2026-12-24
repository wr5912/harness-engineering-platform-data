# 漏洞检查（inspection-vulnerabilities）

汇总目标资产及直接子资产的已有漏洞记录，按稳定标识去重并保留来源。仅完整分页成功且为空时可报告未查到已有记录。子资产或部分分页读取失败时标为不完整。查询不启动新扫描，结果不能证明没有漏洞。

- [调用与依赖定义](../../compositions/inspection-vulnerabilities/composition.json)
- [原生执行流程](../../compositions/inspection-vulnerabilities/flow.json)
- [Python 业务组件](../../compositions/inspection-vulnerabilities/src/vulnerabilities.py)
