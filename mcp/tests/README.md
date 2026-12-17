# MCP 公共测试

这里保存 MCP 数据合同、当前组合清单和业务来源登记的离线校验。测试读取文件和 Git 提交，无需连接外部服务或修改历史 Run。

```bash
pnpm --dir mcp install --offline --frozen-lockfile --ignore-scripts
node --test mcp/tests/validate-catalog.test.mjs mcp/tests/validate-sources.test.mjs
```

在数据仓根目录执行 `node mcp/validate-sources.mts --business-root ../business-agents` 可核对当前业务来源。可用 `--data-root` 指定其他数据工作树。工具输出 JSON 回执，校验通过时退出码为 `0`，发现问题时为 `1`。
