# MCP 对接与发布验收

## 业务读取

目标分组为 `asset-management` v2，公开工具 `discover_assets`，成员 `serverId=platform-compositions`，`composition_id=asset-discovery`。从原生工具的成员 `_meta` 核对 `harness` 固定版本绑定。输入以当前发布工具的 `inputSchema` 为准。

- 启动：读取 MCP 文本块中的原生组合 envelope。`ok:true` 只表明调用获受理；从 `result` 取 `run_id`、`composition_id`、`status`，保留同一 Run。`accepted`、`running`、`completed`、`failed`、`interrupted` 是平台状态。`completed` 仅说明编排结束，不能代替 SOC 业务结论。
- 查询：业务宿主通过 `businessCompositionResults.read` 传入同一分组和原 Run ID，按 `kind: 'run'` 读取已保存的摘要。该查询为只读，不发 SOC 请求。`structuredContent.result.artifacts` 只有 `id`、`filename`、`contentType`、`bytes`，没有正文。支持阶段投影的平台在 `progress.discovery` 返回同一 Run 已保存的核对节点；`observed_at` 是平台观察时间，`observed_times` 保留 SOC 原值（可能不带时区），`counts.total` 是 SOC 任务计数口径，不等同所请求范围的 `scope.count`。未观察到的阶段和数字不填。`accepted` 不等于已启动；SOC 排队取已核实的原阶段，不从平台节点状态推断。孤儿非终态可由平台收口到 `interrupted`，不会重发。
- 产物：宿主为同一分组和 Run 传入 `kind: 'artifact'` 和 `artifactId: 'discovery'`，解析 `structuredContent.result.body` 中的 **JSON 字符串**。`schema_version` 必须为 `asset-discovery/v1`，`run_id` 必须与原 Run 相同；比对原范围、排除与 `autoAdopt:false`。单 IP 没有 SOC 任务号；范围只在已取得相应证据时带 `previewTaskId`、`taskId`，ID 是十进制字符串。范围事实是 `facts.task` 与 `facts.findings`，单 IP 是 `facts.ip`、`facts.connectivity`、`facts.identification`。缺失事实为 `null`，不等于空集合。
- 产物增加 `completion:{status,complete,gap,code?}`。这里的状态是 `completed`、`incomplete`、`failed`、`unknown`，与平台状态不同；登记入口只可继续处理 `complete:true` 的同 Run 事实，并执行本身的候选、授权及确认门禁。范围 `complete:true` 表示本回执的任务身份、终态计数、记录及排除核验通过，`gap` 标记仍待核实的分页或截断。错误目标不返回候选。Run、明细和产物的可见范围由服务端校验。组合不把预览哈希原文送进 LFX 图、Run 进度或产物。
- 产物读取受当前会话、实例和分组授权约束。读取失败时保留原 Run ID，按原记录核对生成状态和可见范围。未生成产物、终态缺事实及读取越权分别按原合同处理。
- 不自动重传。原生去重以相同执行标识、固定实现及输入为准，不会把不同调用标识但相同范围自动合并。持有 Run ID 时查原 Run；运行进程中断后无法用现有公开查询恢复 SOC 轮询，需在受控的运维入口按原任务只读核实，不调用启动工具查状态。若 SOC 启动回执丢失且原预览查询不能证明执行关联，保留 `unknown`，不猜新任务号。已核对的原任务消失与无法识别的 SOC 状态返回不同原因，均不当作 SOC 已确认失败。

## 装载和验收

组合沿用平台通用的装载、版本冻结和分组发布流程。业务实例的登录设置由统一网关管理。Run 准备阶段校验并记录标准化的范围、排除项和连接指纹。执行阶段通过原生 MCP 连接 `ai-soc-master` 调用 SOC，连接凭据沿用平台配置，操作权限由 SOC 接口执行。

当前发布按 [登记](../../compositions/asset-discovery/composition.json) 的 v2 冻结摘要装载 LFX 流程、Python 源码及输入输出合同。MCP 工具继续以 `accepted` 响应受理，发现产物继续使用 `asset-discovery/v1` 合同。SOC 接口核对调用者的目标范围权限，发现任务保留原范围与排除项。

1. 在隔离环境加载包含本组合的 `security-operations-compositions` 宿主，SOC 接口使用模拟数据。源码安装使用 `./packages/tooling/hep-deploy/platform-support/dsh-platform prepare`。通过 `platform_mcp list` 核对提供方的 `lfxWorkflows`，再用当前目录 revision 执行 `dryRunComposition`。[平台源码主机维护入口](https://github.com/wr5912/harness-engineering-platform/blob/main/docs/platform-design/02_系统架构与部署设计.md)
2. 用 `bindCompositionDrafts` 绑定草稿，通过测试实例核对来源摘要、工具发现和装载回执。使用隔离夹具覆盖免登录访问，验证同一个 Run 的状态和产物可按权限读取，越权读取会被拒绝，并且只读查询不触发 SOC 操作。
3. 验收通过后，以同一 revision 和合法输入调用 `publishComposition` 冻结。通过 `platform_mcp test {groupId}` 核对工具 Schema 和 `platform-compositions` 成员元数据。通过 `platform_agents tasks/capabilities` 的 `fixed_binding.group_target_digest` 或原生 `tools/list` 回执核对版本绑定和分组目标摘要。保存装载回执及同一 Run 的状态和产物读取结果。

## 本地复验

从五仓工作区根运行。组合回归和样例使用本地 SOC 夹具，真实 SOC 回执以实际服务为准。图回归经锁定 LFX Worker 的原生 HTTP/SSE 检查两条分支的实际终点和原始结果，由组合 Runtime 套件收集。

```bash
source ./tools/hep-env.sh --inherit
node --import ./harness-engineering-platform/tests/support/composition-fixtures.mjs --test \
  ./manager-workspace/harness-engineering-platform-data/mcp/tests/asset-discovery/discovery.test.mjs
node --import ./harness-engineering-platform/tests/support/composition-fixtures.mjs \
  ./manager-workspace/harness-engineering-platform-data/mcp/tests/asset-discovery/discovery.test.mjs --sample
node --experimental-transform-types --test \
  ./manager-workspace/harness-engineering-platform-data/mcp/tests/asset-discovery/discovery-graph.test.mts
```
