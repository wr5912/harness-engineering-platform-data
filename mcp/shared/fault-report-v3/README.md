# 排故报告固定业务制品

两条排故组合各用一份包内生成物，只执行、保存和提供同一 Run 的制品，不维护报告实现。报告规则、模板与辅助模块只在 `business-agents` 的 `agents/security-operations-expert/` 编辑。冻结与在线运行不读取业务工作树，也不读取另一条组合的私有文件。

[派生脚本](sync-business-renderer.mjs) 锁定完整业务提交及三个输入文件的 SHA-256；它逐字节复制两个业务模块，并生成绑定模板字节和来源摘要的入口。从数据仓根用工作区 `tools/with-env.sh` 包裹以下命令（`--check` 不写文件）：

```sh
node mcp/shared/fault-report-v3/sync-business-renderer.mjs ../business-agents --check
node mcp/shared/fault-report-v3/sync-business-renderer.mjs ../business-agents --write
```

[离线接线检查](verify-wiring.mjs)调用现有扩展构建和 LFX 冻结合同。`--check` 验证候选包、两条组合的历史发布摘要和同 Run 制品回读（隔离夹具）；`--freeze` 另生成这两条组合的 `versions/<flowDigest>/bundle.json`。构建暂存只在业务访问组合的 `.local/`，不保存或发布组合、不调用上游：

```sh
../../tools/with-env.sh node mcp/shared/fault-report-v3/verify-wiring.mjs --check
```

更新固定来源只重建后续版本；已发布冻结包和已保存 Run 的报告不重新计算。候选包不改变公开指针，现场装载及绑定另按平台窗口办理。
