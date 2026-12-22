# MCP 公共测试

公共回归与跨层联调测试；组合专属测试保留在各组合包内的 `tests/`。

- [构建与巡检回归](test.mjs)
- [策略与应急流程及恢复回归](policy-response.test.mjs)
- [巡检运维报告模型](../../../../../manager-workspace/business-agents/agents/security-operations-expert/dsh-home/profiles/web/harness-bundle/plugins/inspection-report-card/test/inspection-operations.offline.test.mjs)
- [同源聊天与HTML产物合同](../../../../../manager-workspace/business-agents/agents/security-operations-expert/dsh-home/profiles/web/harness-bundle/plugins/inspection-report-card/test/inspection-chat-artifact.offline.test.mjs)

`bindings/` 保存指定实例的冻结草稿联调回执，由平台管理动作维护。

组合运行测试通过锁定的官方 LFX 执行真实 flow 和 TypeScript 组件回调，外部 SOC 接口使用固定回执。准备好平台测试依赖后，从 `hep-lab` 工作区根目录运行以下命令。

组合 Loader 和共享测试夹具从 `HARNESS_PROGRAM_ROOT` 的 `tests/support/` 装载。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab platform test test-composition-runtime
```
