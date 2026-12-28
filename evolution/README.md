# 评测与运行证据

当前 Case 由业务仓的 `agents/<agent-id>/evaluation.md` 维护。每次 Run 固定业务提交、输入摘要和执行环境。通过平台按 Run ID 查询结果、判定和关联制品。

已切换的评测域由 PostgreSQL 保存运行事实。文件制品按摘要回查。本目录中的既有记录用于历史取证及迁移核对，保留原始来源。运行状态的归属与恢复见 [ADR-0001](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/docs/adr/0001-data-ownership.md)。
