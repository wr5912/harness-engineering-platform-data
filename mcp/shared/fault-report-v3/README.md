# 巡检与排故报告模板

模板由安全运营智能体的原生 DSH HOME 维护。数据仓从同一业务提交生成[巡检模板与来源](../inspection/report-template.json)、[排故模板](../diagnostic/fault-report.html)和[排故来源](../diagnostic/fault-report-source.json)，由相应编排冻结并交付同 Run 的报告。

加载 hep-lab 的统一环境后，可从数据仓运行：

```bash
node mcp/sync-report-templates.mjs <业务Git仓路径> --check <完整业务提交>
node mcp/shared/fault-report-v3/verify-wiring.mjs --published --business-commit <完整业务提交>
```

模板更新使用 `mcp/sync-report-templates.mjs --write`，随后重新冻结受影响的编排。`verify-wiring.mjs --published` 核对四份发布实际加载的模板资源及排故固定子版本引用。
