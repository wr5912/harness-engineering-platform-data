# 业务访问排查合同测试

- [组件与流程合同](contract.test.mjs)：校验原生图接线、端点与时间范围、只读调用、候选和报告产物。`report` / `chat` 必须引用同次 Run、使用同一模板脚本，并保留安全转义。
- [端点身份](endpoint-identity.test.mjs)：覆盖同 IP 的组件归属、真实多候选、显式选择、分页异常和端点待确认时的未执行检查。
- [业务证据](business-evidence.test.mjs)：覆盖状态、放行/阻断、无监听记录、路径缺口与根因证据边界。
- [目标侧连接证据](target-connection.test.mjs)：使用[合成 SOC 夹具](target-connection-fixture.mjs)验证目标身份、方向、端口、时间窗、缺失绑定和不确认根因的边界。

设 `program_root` 为实际已安装程序根、`workspace_root` 为含 `tools/with-env.sh` 的工作区根，然后从数据仓根目录运行：

```sh
HARNESS_PROGRAM_ROOT="$program_root" HARNESS_ASSET_ROOT="$PWD" \
  "$workspace_root/tools/with-env.sh" node \
  --import "$program_root/platform/mcp/security-operations/test-bootstrap.mjs" \
  --test mcp/compositions/troubleshooting-business-access/tests/*.test.mjs
```

组件回归复用已安装的 esbuild 做内存构建；外部 SOC 由 Mock 替代，不安装依赖、不访问线上。结果不证明官方 LFX 调度、平台装载或真实业务结论。发布验证按[编排合同](../docs/contract.md#验证)办理。
