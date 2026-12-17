# 业务访问排查回归

[Python 工作流测试](python-workflow.test.mjs)通过正式 LFX Worker 和临时 Run 存储验证画布。SOC 返回为明确登记的隔离夹具，不使用外部服务。

从 hep-lab 加载环境并运行定向检查：

```bash
source ./tools/hep-env.sh --inherit
cd harness-engineering-platform
node --import ./tests/support/composition-fixtures.mjs --test tests/platform/hep-mcp/mcp-lfx-troubleshooting.test.mjs
```

[受控提议回归](controlled-diagnostic-proposal.test.mjs)另外核对候选登记、现行 GET Schema、冻结参数和独立超时。
