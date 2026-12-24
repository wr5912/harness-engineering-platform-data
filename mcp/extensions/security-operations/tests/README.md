# 安全运营扩展回归

测试入口覆盖扩展、编排与业务报告。组合专属用例见[公共测试](../../../tests/README.md)。

- [构建与巡检回归](test.mjs)
- [策略与应急流程及恢复回归](policy-response.test.mjs)
- [巡检运维报告模型](https://github.com/wr5912/business-agents/blob/feat/PLATFORM-quasi-production-20261122/agents/security-operations-expert/dsh-home/profiles/web/harness-bundle/plugins/inspection-report-card/test/inspection-operations.offline.test.mjs)
- [同源聊天与HTML产物合同](https://github.com/wr5912/business-agents/blob/feat/PLATFORM-quasi-production-20261122/agents/security-operations-expert/dsh-home/profiles/web/harness-bundle/plugins/inspection-report-card/test/inspection-chat-artifact.offline.test.mjs)

组合运行测试通过锁定的官方 LFX 执行流程和 Python 业务模块，外部 SOC 接口使用固定回执。准备好平台测试依赖后，从 `hep-lab` 工作区根目录运行以下命令。

组合 Loader 和共享测试夹具从 `HARNESS_PROGRAM_ROOT` 的 `tests/support/` 装载。

```bash
source ./tools/hep-env.sh --inherit
./tools/hep-lab platform test test-composition-runtime
```
