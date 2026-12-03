# 工具组合编排

组合登记以 [`../compositions.json`](../compositions.json) 为唯一入口，当前状态由 `hep mcp catalog` 从当前组合定义计算。各组合的定义、实现、版本和测试材料只保存在对应目录中。

运行以下命令重新校验并生成当前清单：

```bash
python3 mcp/validate_catalog.py --json
```

没有 `composition.json` 的目录会标记为 `unregistered`，不会被平台组合目录加载。`published`、`draft`、依赖闭包、LLM 需求、外部依赖和副作用以清单字段为准；历史 Run 与历史资料保持原样。

## 发布版本

在本组合源码中维护输入和业务输出 Schema。TypeScript 编排在工厂中声明 `inputSchema` 和 `outputSchema`，纯 Python LFX 编排在 `flow.json` 的 `metadata.hep.contract` 声明 `schemaVersion: 1`、两份 Schema 和 `responseMode`。`responseMode` 取 `complete` 或 `accepted`，分别对应同步完成和先返回运行受理回执。平台试跑并发布同一候选，把合同、流程和执行代码一并写入按 `flowDigest` 寻址的制品。日常更新从草稿重新发布，保留原有版本记录和包字节。

已有 TypeScript 归档从校验过的原包提取合同。纯 Python 和非 LFX 历史版本如需恢复调用，根据对应历史证据向 `versions` 的指定记录一次性补录 `legacyContract`。其中 `contract` 保存原输入输出及返回模式，`contractDigest` 使用平台 `compositionContractDigest` 计算，`sourceDigest` 填原冻结包的 `flowDigest` 或已核实的非 LFX 运行器源码摘要。保留原 `versionId`。缺少对应证据的历史记录可继续用于查询，执行会报告该版本不可用。

威胁取证和研判提交共享业务算法及证据合同。更新现有合同下的实现时，在数据仓使用同一业务提交生成算法制品，再成对冻结两份编排。

```bash
node mcp/shared/threat-judgement/sync-algorithms.mjs ../business-agents --write "$business_commit"
node mcp/shared/threat-judgement/build-split.mjs ../../harness-engineering-platform --freeze ../business-agents "$business_commit"
```

冻结命令校验算法源提交、该提交中的 Skill、两份候选的算法摘要和合同，再一次保存两个指针。工作区正式发布继续运行成对合同及 LFX 执行回归。修改合同的版本需要用新版 Skill 和两份候选一起验收。
