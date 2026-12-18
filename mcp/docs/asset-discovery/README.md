# 资产发现组合

`asset-discovery` 将单 IP 连通性和识别、或 SOC 范围发现编排成异步原生 Run。已发布的 `discover_assets` 通过 `asset-management` v2 分组提供。业务宿主按当前会话权限读取同一 Run 的状态和发现产物。

- [定义与当前冻结制品指针](../../compositions/asset-discovery/composition.json) · [LFX 流程](../../compositions/asset-discovery/flow.json) · [Python 实现](../../compositions/asset-discovery/src/discovery.py)
- [MCP 对接与发布验收](contract.md)
- [组件离线回归](../../tests/asset-discovery/discovery.test.mjs) · [原生 Run 与 MCP 传输回归](../../tests/asset-discovery/discovery-native.offline.test.mjs) · [官方 LFX 图回归](../../tests/asset-discovery/discovery-graph.test.mts)
