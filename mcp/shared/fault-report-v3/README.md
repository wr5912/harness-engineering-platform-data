# 排故报告固定业务制品

两条排故组合各用一份包内生成物，只执行、保存和提供同一 Run 的制品，不维护报告实现。报告规则、模板与辅助模块只在 `business-agents` 的 `agents/security-operations-expert/` 编辑。冻结与在线运行不读取业务工作树，也不读取另一条组合的私有文件。

[派生脚本](sync-business-renderer.mjs) 从同一个固定 Git 提交校验并读取模块、依赖与 `FAULT_REPORT_TEMPLATE_PATH`，调用业务模块的 `describeFaultReportTemplate` 生成来源。使用统一环境选定的程序仓和构建依赖提取报告用到的 JSON 注入入口，同时保留报告模块、模板和来源的固定字节。每条组合可独立冻结和离线执行。`--write` 更新生成物，`--check` 逐字节核对生成物，两者均保留已有发布。参数可以是含该 Git 对象的业务仓或只读来源快照。

```sh
node mcp/shared/fault-report-v3/sync-business-renderer.mjs <业务Git仓路径> --write <完整业务提交>
node mcp/shared/fault-report-v3/sync-business-renderer.mjs <业务Git仓路径> --check <完整业务提交>
node mcp/shared/fault-report-v3/verify-wiring.mjs --freeze --business-commit <完整业务提交>
```

[离线接线检查](verify-wiring.mjs) 复用平台扩展构建与 LFX 冻结合同，只在忽略的暂存目录构建这两个组合。`--check` 检查候选，`--freeze` 同时保存两份 `versions/<flowDigest>/bundle.json`；两者均验证冻结渲染器生成的 `details.report_template`、`chat`、`report`，以及历史版本和原件读取。未指定配套离线版本时，候选检查不能作为父组合的发布门禁。

取得设备离线的实际发布版本后，将业务访问草稿的 `options.fixedDependencies` 指向该版本。业务访问发布前运行 `verify-wiring.mjs --check <设备离线发布版本ID> --business-commit <完整业务提交>`，核对依赖版本、冻结摘要和业务来源。两项发布后运行 `verify-wiring.mjs --published --business-commit <完整业务提交>` 作为部署前门禁。此处的业务提交取自本次交付，门禁核验包内来源和两个发布指针，任一不符即停止验收。目标实例的两项新 Run 均须回读实际组合版本和模板来源。历史 Run 保留当时版本和已存原件。
