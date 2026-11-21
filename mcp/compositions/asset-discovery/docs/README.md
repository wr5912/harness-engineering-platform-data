# 资产发现组合

`asset-discovery` 将单 IP 连通性和识别、或 SOC 范围发现编排成异步原生 Run。业务实例沿用平台的通用访问模式。当前组合为草稿，真实 SOC 调用仍缺少目标范围授权接入。

- [定义](../composition.json) · [原生流程](../flow.json) · [输入、业务状态与产物实现](../src/index.ts)
- [MCP 对接与发布验收](contract.md)
- [离线回归及产物输出入口](../tests/discovery.test.mjs) · [官方 LFX 图回归](../tests/test_lfx.py)
