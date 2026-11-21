# 资产发现组合

`asset-discovery` 将单 IP 连通性和识别、或 SOC 范围发现编排成异步原生 Run；不生成 UI、不登记资产。当前是未发布草稿，真实执行在缺少受信平台授权能力时拒绝。

- [定义](../composition.json) · [原生流程](../flow.json) · [输入、业务状态与产物实现](../src/index.ts)
- [MCP 对接与受控装载](contract.md)
- [离线回归及产物输出入口](../tests/discovery.test.mjs) · [官方 LFX 图回归](../tests/test_lfx.py)
