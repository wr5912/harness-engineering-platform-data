# 巡检与排故固定报告制品

为常规／深度巡检及两项排故组合复用固定业务模板，不改变运行或原始证据。

- [巡检报告适配](inspection.ts)：原 HTML 使用同 Run 的 `details`；保留 Markdown 制品。
- [原排故报告适配](fault.ts)：沿用冻结包已脱敏的报告与聊天投影；只替换模板，必要时节选聊天中的原始回执。原 `details` 字节不变，其中的旧模板元数据说明基础制品；新 HTML 的 `<meta>` 说明实际渲染模板。
- [新派生版本排故适配](fault-with-template-provenance.ts)：显式选择此入口时，`details.report_template` 指向实际渲染模板，原字段留存为 `details.base_report_template`；沿用原适配的 HTML 与非元数据证据，不用于旧版本或历史 Run。
- [模板快照生成及校验](sync-templates.mjs)：从固定业务 Git 提交逐字节读取；`templates.generated.ts` 仅为制品。用 `node sync-templates.mjs <business-agents 路径> --check` 核对。
- [离线合同测试](artifacts.test.mjs)：核对同 Run、脚本与样式字节、CSP、兼容与拒绝路径。
