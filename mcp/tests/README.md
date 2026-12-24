# MCP 公共测试

在数据仓根目录运行离线回归，验证组合清单与业务来源校验器。测试使用隔离夹具。

```bash
pnpm --dir mcp install --offline --frozen-lockfile --ignore-scripts
node --test mcp/tests/validate-catalog.test.mjs mcp/tests/validate-sources.test.mjs
```

当交付要求全部来源固定在同一业务提交时，在数据仓根目录运行 `node mcp/validate-sources.mts --business-root ../manager-workspace/business-agents`。校验器以业务仓 HEAD 对照各项登记，输出 JSON，发现差异返回 1。各智能体分别固定不同版本时，按登记的 `source_ref` 和 `source_commit` 逐项核对目标资产及授权。可用 `--data-root` 指定其他数据工作树。

## 排障回归

在七仓根目录加载环境。以下回归用正式 LFX Worker、临时 Run 存储和隔离的 SOC 回执验证[业务访问](troubleshooting-business-access/python-workflow.test.mjs)与[设备离线](troubleshooting-device-offline/python-workflow.test.mjs)。

```bash
source ./tools/hep-env.sh --inherit
cd harness-engineering-platform
node --import ./tests/support/composition-fixtures.mjs --test tests/platform/hep-mcp/mcp-lfx-troubleshooting.test.mjs
```

[受控提议测试](troubleshooting-business-access/controlled-diagnostic-proposal.test.mjs)另查候选登记、当前 GET Schema、冻结参数与独立超时。隔离回执只证明夹具覆盖的路径。
