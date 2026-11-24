# MCP 对接与发布验收

## 业务读取

目标分组为 `asset-management` v2，公开工具 `discover_assets`，成员 `serverId=platform-compositions`，`composition_id=asset-discovery`。原生发现的成员 `_meta` 与 `harness` 固定版本绑定都需核对；不要从建议名称推导 DSH 客户端命名。输入以 [`create().inputSchema`](../src/index.ts) 为准，没有 `autoAdopt` 或恢复入参。

- 启动：读取 MCP 文本块中的原生组合 envelope。`ok:true` 只表明调用获受理；从 `result` 取 `run_id`、`composition_id`、`status`，保留同一 Run。`accepted`、`running`、`completed`、`failed`、`interrupted` 是平台状态。`completed` 仅说明编排结束，不能代替 SOC 业务结论。
- 查询：`get_composition_run({run_id})` 为只读业务查询，不发 SOC 请求。成功后的 envelope 是 `{ok:true,result:<Run 摘要>}`，`result.artifacts` 只有 `id`、`filename`、`contentType`、`bytes`，没有正文。支持阶段投影的平台在 `progress.discovery` 返回同一 Run 已保存的核对节点；`observed_at` 是平台观察时间，`observed_times` 保留 SOC 原值（可能不带时区），`counts.total` 是 SOC 任务计数口径，不等同所请求范围的 `scope.count`。未观察到的阶段和数字不填。`accepted` 不等于已启动；SOC 排队取已核实的原阶段，不从平台节点状态推断。孤儿非终态可由平台收口到 `interrupted`，不会重发。
- 产物：`get_composition_artifact({run_id,artifactId:"discovery"})` 的 `result.body` 是 **JSON 字符串**，先解析 MCP 文本 envelope，再解析 `body`。`schema_version` 必须为 `asset-discovery/v1`，`run_id` 必须与原 Run 相同；比对原范围、排除与 `autoAdopt:false`。单 IP 没有 SOC 任务号；范围只在已取得相应证据时带 `previewTaskId`、`taskId`，ID 是十进制字符串。范围事实是 `facts.task` 与 `facts.findings`，单 IP 是 `facts.ip`、`facts.connectivity`、`facts.identification`。缺失事实为 `null`，不等于空集合。
- 产物增加 `completion:{status,complete,gap,code?}`。这里的状态是 `completed`、`incomplete`、`failed`、`unknown`，与平台状态不同；登记入口只可继续处理 `complete:true` 的同 Run 事实，并执行本身的候选、授权及确认门禁。范围 `complete:true` 表示本回执的任务身份、终态计数、记录及排除核验通过，`gap` 标记仍待核实的分页或截断。错误目标不返回候选。Run、明细和产物的可见范围由服务端校验。组合不把预览哈希原文送进 LFX 图、Run 进度或产物。
- 产物超出 MCP 传输限制时，对同一 `run_id` 和 `artifactId` 传 `offset:0`（可选 `limit`），沿 `result.page.next_offset` 读至 `null`，核对 UTF-8 字节数和 `sha256` 后再解析完整 JSON；不把传输超限当成原始数据不全。未生成产物、终态缺事实及读取越权仍分别返回原合同结果。
- 不自动重传。原生去重以相同执行标识、固定实现及输入为准，不会把不同调用标识但相同范围自动合并。持有 Run ID 时查原 Run；运行进程中断后无法用现有公开查询恢复 SOC 轮询，需在受控的运维入口按原任务只读核实，不调用启动工具查状态。若 SOC 启动回执丢失且原预览查询不能证明执行关联，保留 `unknown`，不猜新任务号。已核对的原任务消失与无法识别的 SOC 状态返回不同原因，均不当作 SOC 已确认失败。

## 装载和验收

组合沿用平台通用的装载、版本冻结和分组发布流程。业务实例的登录设置由统一网关管理。Run 准备阶段校验并记录标准化的范围、排除项和连接指纹。执行阶段通过原生 MCP 连接 `ai-soc-master` 调用 SOC，连接凭据沿用平台配置，操作权限由 SOC 接口执行。

1. 在隔离环境加载包含本组合的 `security-operations-compositions` 宿主，SOC 接口使用模拟数据。源码安装使用 `./platform/dsh-platform prepare`。通过 `platform_mcp list` 核对 `extension.workflows`，再用当前目录 revision 执行 `dryRunComposition`。[平台源码主机维护入口](https://github.com/wr5912/harness-engineering-platform/blob/main/docs/platform-design/02_系统架构与部署设计.md)
2. 用 `bindCompositionDrafts` 绑定草稿，通过测试实例核对来源摘要、工具发现和装载回执。使用隔离夹具覆盖免登录访问，验证同一个 Run 的状态和产物可按权限读取，越权读取会被拒绝，并且只读查询不触发 SOC 操作。
3. 验收通过后，以同一 revision 和合法输入调用 `publishComposition` 冻结。通过 `platform_mcp test {groupId}` 核对工具 Schema 和 `platform-compositions` 成员元数据。通过 `platform_agents tasks/capabilities` 的 `fixed_binding.group_target_digest` 或原生 `tools/list` 回执核对版本绑定和分组目标摘要。保存装载回执及同一 Run 的状态和产物读取结果。

## 本地复验

从数据仓根运行，不访问 SOC；样例由实现现场生成，不承诺真实 SOC 回执等同夹具字段。

```bash
../../tools/with-env.sh node --test mcp/compositions/asset-discovery/tests/discovery.test.mjs
../../tools/with-env.sh node mcp/compositions/asset-discovery/tests/discovery.test.mjs --sample
../../tools/with-env.sh bash -c 'PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="../../.local/pytest-lfx/lib/python3.12/site-packages:$HARNESS_PROGRAM_ROOT/platform/mcp/lfx" "$HEP_LFX_PYTHON" -m pytest -q mcp/tests mcp/compositions/asset-discovery/tests/test_lfx.py'
```
