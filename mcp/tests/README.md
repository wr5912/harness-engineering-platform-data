# MCP 公共测试

在数据仓根目录运行离线回归，验证组合清单与业务来源校验器。测试使用隔离夹具。

```bash
pnpm --dir mcp install --offline --frozen-lockfile --ignore-scripts
node --test mcp/tests/validate-catalog.test.mjs mcp/tests/validate-sources.test.mjs
```

当交付要求全部来源固定在同一业务提交时，在数据仓根目录运行 `node mcp/validate-sources.mts --business-root ../manager-workspace/business-agents`。校验器以业务仓 HEAD 对照各项登记，输出 JSON，发现差异返回 1。各智能体分别固定不同版本时，按登记的 `source_ref` 和 `source_commit` 逐项核对目标资产及授权。可用 `--data-root` 指定其他数据工作树。
