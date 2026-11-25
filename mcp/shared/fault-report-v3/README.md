# 排故报告 v3 渲染

业务访问与设备离线组合通过 `@mcp-shared/fault-report-v3/report-artifacts.ts` 生成同次 Run 的 `report`、`chat` 和 `details`，不读取彼此私有包。独立原报告使用精确脚本字节的 CSP 摘要；聊天仅按交付上限节选原始回执。

[模板快照](fault-template.generated.ts) 是固定 `business:security-operations-expert` Git 模板的生成物，不是可编辑来源。[同步脚本](sync-fault-template.mjs) 从完整提交读取模板；使用 `node sync-fault-template.mjs <business-agents 路径> <完整提交> --check` 核对已有快照。每个组合发布时冻结自己的执行包，更新快照不改变已发布版本或原 Run。
