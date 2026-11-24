# 资产发现组合

`asset-discovery` 将单 IP 连通性和识别、或 SOC 范围发现编排成异步原生 Run。已发布的 `discover_assets` 通过 `asset-management` v2 分组提供。同一分组提供 `get_composition_run` 和 `get_composition_artifact`，用于查询运行状态和读取发现产物。

- [定义](../composition.json) · [原生流程](../flow.json) · [输入、业务状态与产物实现](../src/index.ts)
- [MCP 对接与发布验收](contract.md)
- [组件离线回归](../tests/discovery.test.mjs) · [原生 Run 与 MCP 传输回归](../tests/discovery-native.offline.test.mjs) · [官方 LFX 图回归](../tests/test_lfx.py)
