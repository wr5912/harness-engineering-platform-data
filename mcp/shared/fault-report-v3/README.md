# 排故报告冻结模板

业务模板由安全运营智能体维护。两份排故流程显式冻结同一份[模板资源](../diagnostic/fault-report.html)和[来源摘要](../diagnostic/fault-report-source.json)。[Python 产物钩子](../diagnostic/report.py)核对模板与展示脚本摘要，并交付同 Run 的 `report`、`details` 和 `chat`。

加载 hep-lab 的统一环境后，可从数据仓运行：

```bash
node mcp/shared/fault-report-v3/sync-business-renderer.mjs <业务Git仓路径> --check <完整业务提交>
node mcp/shared/fault-report-v3/verify-wiring.mjs --check --business-commit <完整业务提交>
```

模板更新使用 `sync-business-renderer.mjs --write` 从指定业务提交提取模板。`verify-wiring.mjs --freeze` 另保存当前候选制品。`--published` 核对目前发布的两份固定 Python 制品及其固定子版本引用。上述检查不发出 SOC 请求。产物渲染、内容安全和真实 Worker 交付由各组合的 Python 工作流测试覆盖。
