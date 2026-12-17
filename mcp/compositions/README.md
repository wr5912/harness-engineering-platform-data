# 工具组合编排

组合登记以 [`../compositions.json`](../compositions.json) 为唯一入口，当前状态由 `hep mcp catalog` 从当前组合定义计算。各组合的定义、实现和冻结版本保存在对应目录中。设计与说明见 [MCP 文档](../docs/README.md)，组合测试统一见 [MCP 测试](../tests/README.md)。

已知 ID 时直接读取 `<id>/composition.json`；固定发布快照从该对象登记的版本定位。有运行 ID 时查询该次运行，按需取对应产物。需要盘点或检查依赖闭包时，运行以下命令生成完整清单。

```bash
python3 mcp/validate_catalog.py --json
```

没有 `composition.json` 的目录会标记为 `unregistered`，不会被平台组合目录加载。`published`、`draft`、依赖闭包、LLM 需求、外部依赖和副作用以清单字段为准；历史 Run 与历史资料保持原样。

## 发布版本

在本组合源码中维护输入和业务输出 Schema。TypeScript 编排在工厂中声明 `inputSchema` 和 `outputSchema`，纯 Python LFX 编排在 `flow.json` 的 `metadata.hep.contract` 声明 `schemaVersion: 1`、两份 Schema 和 `responseMode`。`responseMode` 取 `complete` 或 `accepted`，分别对应同步完成和先返回运行受理回执。平台试跑并发布同一候选，把合同、流程和执行代码一并写入按 `flowDigest` 寻址的制品。日常更新从草稿重新发布，保留原有版本记录和包字节。

已有 TypeScript 归档从校验过的原包提取合同。纯 Python 和非 LFX 历史版本如需恢复调用，根据对应历史证据向 `versions` 的指定记录一次性补录 `legacyContract`。其中 `contract` 保存原输入输出及返回模式，`contractDigest` 使用平台 `compositionContractDigest` 计算，`sourceDigest` 填原冻结包的 `flowDigest` 或已核实的非 LFX 运行器源码摘要。保留原 `versionId`。缺少对应证据的历史记录可继续用于查询，执行会报告该版本不可用。

威胁取证和提交使用同一份 TypeScript 证据合同，共用的实现位于 `mcp/shared/threat-judgement/`。指定同批交付的业务 Skill 提交，成对冻结两份编排。

```bash
node mcp/shared/threat-judgement/build-split.mjs ../../harness-engineering-platform --freeze ../business-agents "$business_commit"
```

冻结命令读取指定提交中的 Skill，校验两份候选的输入合同和取证实现标识，再一次保存两个发布指针。工作区正式发布继续运行成对合同及 LFX 执行回归。验收同时使用新版 Skill 和两份候选。
