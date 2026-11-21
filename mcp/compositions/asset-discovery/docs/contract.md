# MCP 对接与受控装载

## 业务读取

目标分组为 `asset-management` v2，公开工具 `discover_assets`，成员 `serverId=platform-compositions`，`composition_id=asset-discovery`。原生发现的成员 `_meta` 与 `harness` 固定版本绑定都需核对；不要从建议名称推导 DSH 客户端命名。输入以 [`create().inputSchema`](../src/index.ts) 为准，没有 `autoAdopt` 或恢复入参。

- 启动：读取 MCP 文本块中的原生组合 envelope。`ok:true` 只表明调用获受理；从 `result` 取 `run_id`、`composition_id`、`status`，保留同一 Run。`accepted`、`running`、`completed`、`failed`、`interrupted` 是平台状态。`completed` 仅说明编排结束，不能代替 SOC 业务结论。
- 查询：`get_composition_run({run_id})` 为只读业务查询，不发 SOC 请求。成功后的 envelope 是 `{ok:true,result:<Run 摘要>}`，`result.artifacts` 只有 `id`、`filename`、`contentType`、`bytes`，没有正文。孤儿非终态可由平台收口到 `interrupted`，不会重发。
- 产物：`get_composition_artifact({run_id,artifactId:"discovery"})` 的 `result.body` 是 **JSON 字符串**，先解析 MCP 文本 envelope，再解析 `body`。`schema_version` 必须为 `asset-discovery/v1`，`run_id` 必须与原 Run 相同；比对原范围、排除与 `autoAdopt:false`。单 IP 没有 SOC 任务号；范围只在已取得相应证据时带 `previewTaskId`、`taskId`，ID 是十进制字符串。范围事实是 `facts.task` 与 `facts.findings`，单 IP 是 `facts.ip`、`facts.connectivity`、`facts.identification`。缺失事实为 `null`，不等于空集合。
- 产物增加 `completion:{status,complete,gap,code?}`。这里的状态是 `completed`、`incomplete`、`failed`、`unknown`，与平台状态不同；登记入口只可继续处理 `complete:true` 的同 Run 事实，并执行本身的候选、授权及确认门禁。范围 `complete:true` 表示本回执的任务身份、终态计数、记录及排除核验通过，不表示 SOC 全量候选已证明；`gap` 仍提示分页或截断尚未核实。错误目标不返回候选。部署必须确保敏感数据不能由普通调试或跨 Session 查询取得；组合不把预览哈希原文送进 LFX 图、Run 进度或产物。
- 不自动重传。原生去重以相同执行标识、固定实现及输入为准，不会把不同调用标识但相同范围自动合并。持有 Run ID 时查原 Run；中断后无法用现有公开查询恢复 SOC 轮询，需在受控的运维入口按原任务只读核实，不调用启动工具查状态。若 SOC 启动回执丢失且原预览查询不能证明执行关联，保留 `unknown`，不猜新任务号。

## 受控装载顺序

1. 平台研发接入组合所需的 `authorizeAssetDiscovery`：从已验签发布实例的真实主体、Session、入口与本次请求取得精确范围授权，并在服务端验证目标和操作。不接受普通分组 Bearer、匿名实例、模型自填字段或 `readOnlyHint` 当作授权。当前扩展未提供该能力，草稿默认拒绝派发。真实 SOC 叶子仍走按实际目标的原生授权。对同组及其他分组共享的原生 Run/产物/明细查询，也必须在服务器侧验证该组合 Run 的归属；不能只通过不展示成员或使用难猜的 Run ID 实现隔离。
2. 在独立验证平台，或运维批准的维护窗口内，按[平台源码主机维护入口](https://github.com/wr5912/harness-engineering-platform/blob/main/docs/platform-design/02_系统架构与部署设计.md)在含本组合的固定快照上重新构建宿主（源码安装用 `./platform/dsh-platform prepare`），再通过当前安装的原生启动入口加载 `security-operations-compositions`。不用业务实例 `reload` 冒充宿主装载。首次只连隔离 SOC 夹具。用 `platform_mcp list` 确认 `extension.workflows` 中的 `asset-discovery`，然后用最新目录 revision 做 `dryRunComposition`。真实请求、模型调用与业务验收不属于 dry。
3. 复用统一网关托管的 `access_mode:authenticated`、`identity_mode:published` 验证实例，校验其装载回执、实际来源摘要与业务权限。先用 `bindCompositionDrafts` 绑定已装载的草稿供隔离实例发现。联调绑定只隔离草稿的版本和实例来源，不替代权限，也不隔离工作区共享 Run 存储。保持匿名 `1120`、正式分组和现有巡检/排障发布不动。验证受信原 Session 可查、不同 Session 与通用 Bearer 均不可执行或读取该组合的受控 Run，且普通查询不触发任何 SOC 请求。
4. 隔离验证成功后才以同一 revision 和合法输入调用 `publishComposition` 冻结。逐项回读工具 Schema、`platform-compositions` 成员元数据、固定版本及分组目标摘要。`platform_mcp test {groupId}` 可回读组内工具与成员，但不回传原生顶层 `_meta` 的目标摘要；固定发布绑定从 `platform_agents tasks/capabilities` 取 `fixed_binding.group_target_digest`，或在真实原生 `tools/list` 回执读取。最终保存受信实例装载与同 Run 的状态、JSON 产物读取回执。

## 本地复验

从数据仓根运行，不访问 SOC；样例由实现现场生成，不承诺真实 SOC 回执等同夹具字段。

```bash
../../tools/with-env.sh node --test mcp/compositions/asset-discovery/tests/discovery.test.mjs
../../tools/with-env.sh node mcp/compositions/asset-discovery/tests/discovery.test.mjs --sample
../../tools/with-env.sh bash -c 'PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="../../.local/pytest-lfx/lib/python3.12/site-packages:$HARNESS_PROGRAM_ROOT/platform/mcp/lfx" "$HEP_LFX_PYTHON" -m pytest -q mcp/tests mcp/compositions/asset-discovery/tests/test_lfx.py'
```
