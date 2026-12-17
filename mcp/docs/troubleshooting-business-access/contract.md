# 输入、证据与执行边界

## 对象与范围

[原生流程](../../compositions/troubleshooting-business-access/flow.json)同时用于执行和画布；[组件入口](../../compositions/troubleshooting-business-access/src/index.ts)维护输入与事实合同，[编排登记](../../compositions/troubleshooting-business-access/composition.json)标识当前版本和连接。输入为源、目标 IP，单一协议和端口，以及可选 `assetId`。故障起点可未知；历史查询窗可省略，若提供则须成对、递增并明确时区。查询窗、回执时间不替代故障起点或观测时间。

端点按完整分页后的精确 IP 核对。显式 `assetId` 必须匹配该 IP；未指定时，仅按确证的同 IP 组件到主机的直接归属归并，不按名称或共同上级合并。多个独立候选以 `endpoint_identities` 交付含 `selector` 的清单；需要选择时先建议确认端点，依赖该身份的检查以 `unexecuted_checks` 明示，唯一对侧的独立 SOC 状态可保留。选择后用已确认的 IP 和资产 ID 发起新诊断，不更改旧 Run 的冻结输入。

## 证据与报告

只读既有 SOC 资产、在线状态、路径、按服务冻结的流量与端口记录等数据。候选规则或静态路径不替代实际会话；放行观察不证明 TCP 握手，端口 `NO_RECORD` 不证明未监听，SOC 离线标签不独立证明访问故障原因。检查失败、未执行、无记录、已返回事实和无法确认分别保存。不从源端发起主动连接或探测，不修改配置或设备状态。

核对源、目标后优先查询路径。有明确故障窗口时先读该窗口内的路径流量证据。SOC 配置路径不完整或接口状态有缺口时，按同一 IP、协议和端口调用 `get_graph_path_query`（`includeNetworkPath=true`）。候选分段保留每一段的设备、接口及来源。候选段上的防火墙配置单独保存，实际影响仍需同一连接的证据。路径查询无结果或失败后，继续可执行的端点、端口和策略检查。

`report` 与 `chat` 来自同一 Run 及同一固定模板；`details` 保留结构化事实、候选、轮次和已脱敏回执。聊天制品遵守原生交付大小限制，仅节选原始回执，不裁剪可读结论。报告读取不重新执行诊断。外层 `completed` 表示编排完成，不表示根因已确认或故障已恢复。

`report` 和 `chat` 通过[本包的固定业务派生制品](../../shared/fault-report-v3/README.md)使用同一个业务模板；独立打印从已校验的原报告字节打开，不拼接旧打印页。完整轮次和候选明细从 `details` 查询。设备可用性组合沿用登记的固定发布版本，不读其私有文件。

## V1 阶段 A

[工具池](../../compositions/troubleshooting-business-access/src/tool-pool-v1.ts)随组合执行包冻结。路径流量只在明确 `from/to` 时适用；使用 `srcIp/dstIp/port/protocol/probeStartMs/probeEndMs` 读取已存日志。两个 `probe*Ms` 是 UTC epoch 毫秒查询边界，不下发探测。未指定资产 ID 且按原 IP 核对后确认无匹配资产，不妨碍该日志读取；资产歧义、显式资产 ID 不匹配或身份查询失败时不绕过。按原连接、时间和 `index+id` 投影；未归属观察保持未归属；查询边界与日志搜集完整性分开记录。最新策略流或监听记录不代替故障时间证据。

只有需核实接口、进出方向或规则原文时才传 `includeEventDetail: true`；装载时须提供工具池声明的 `event: ai-soc-event` 连接。只按索引和事件 ID 回读至多一条已匹配原连接且有明确观察点的事件，原文失败与既有观察分别留证。故障窗内已核的正向拒绝可支持策略候选；没有原客户端同次失败回执时，不确认根因。两项轻量 Skill 与原客户端动作不由阶段 A 组合执行。

端口无记录或配置路径不完整时，目标侧补证只在已有故障窗和唯一目标身份下适用。装载该候选须为组合绑定 `event: ai-soc-event`，并核准实际业务调用身份的 `search_event_evidence` 只读权限及现有 `master` 资产来源绑定读取权限。本次只验证离线合同，不更改已发布版本或实例授权。TCP 入站事件仅是目标进程观察；地址转换未核实则只保留候选。没有原客户端同次失败和对应应用证据，不确认根因，也不把历史监听、空页或主机收包视为业务结果。

### 现场验证能力

业务访问组合使用 `response: ai-soc-response`。当前 TCP 排故按现有证据核对动作资格。组合只依次读取 `get_resp_action_defs` 和 `get_resp_actions_target_candidates`，按本次原客户端动态筛选，在 `endpoint_verification` 记录可用性。业务受管运行时按当轮范围和原生权限执行合格原客户端的单端口 TCP 动作。目标设备的已有 SOC 监听查询、现有采集结果和实例本机监听各按实际观察位置引用。

工具池还登记实例本地对照和指定旁路 SOC 动作。原组合保存查询事实，动作按业务实例的当轮用户授权执行。原 Run、原目标和指定端口由业务受管入口核对，实时对照回执在同会话按实际执行位置保存。实例 TCP 与目标监听分别取证。

### 延续与跨版本补证

现有 `resume_run_id` 只支持同一固定版本、同冻结输入、同连接指纹和有权读取的终态 Run；未知执行不重发。它不接收跨版本补证。后续若确需关联，候选方式是以新 Run 保存单独回执，最少引用原 `run_id`、原组合 `versionId`、冻结输入摘要，并登记新证据的来源回执 ID、对象与观测时间；核对原 Run 授权和同对象时间适用性后再关联。该方式本阶段未开放；原 HTML 和 Run 不覆盖。

## 验证

先运行[离线合同回归](../../compositions/troubleshooting-business-access/tests/README.md)，再经平台保存、dry、发布并回读固定执行包。dry 无上游请求，不证明真实运行。装载与业务验收以目标实例新会话调用的版本、同 Run 明细和实际报告为准。
## 证据、报告与公开依赖

只调用已发现的资产、SOC状态、固定快照告警及配置路径只读操作。告警页覆盖不足或合同不明保留partial及原错误，零告警不判无故障；配置模型UNKNOWN/NO_DATA不被reachable=false覆盖，也不作为源端连接实测。每项保留来源服务/操作、查询起止、原回执及本Run/node引用；源观测和时区缺失保持unknown，不拿查询时间或evaluatedAt补观测。敏感键值脱敏。

既有artifacts输出完整UTF-8 HTML和JSON。HTML正文按对象、状态、已得证据、候选六态、轮次、缺口和下一步呈现，原始JSON仅放默认收起的details；源字符串转义。incomplete不表示修复成功；执行未知、请求失败、收到响应和未执行分开记录；从原run_id查看报告不会重新诊断，不调用Java旧诊断/报告。

公开依赖为[公共action-api.ts](https://github.com/wr5912/harness-engineering-platform/blob/main/platform/plugin/src/mcp/action-api.ts)的SOC类型与解包，以及平台提供的WorkflowContext、官方LFX/hep_lfx的HepInput/HepBatch及component/progress桥。包内body复用本包TS模块，不读兄弟组合私有文件、不引用可变子组合或另一份执行入口。程序根只作为研发测试工具依赖，不作为业务配置或临时数据来源。

## 构建交接与验证状态

[合同测试](<../../compositions/troubleshooting-business-access/tests/README.md>)核对冻结、只读边界、进度异常、分支闭包、汇总、HTML安全及中文条件标签；共享判据测试还核对时间分离、六态、冲突相关性、真实schema参数范围和未知执行不重发，业务场景回归禁止网络。历史[管理回执](<management-receipts.json>)与当前本地未保存草稿分别解释，不能把历史dry视为当前草稿。

运行时公开共享依赖包括 MCP action-api.ts、按摘要装载的业务报告文档与故障分析模块，以及平台 workflow/LFX 桥，不导入兄弟包私有实现。HTML 使用公共报告组件及带摘要的受信脚本；原始完整事实另存 details 产物，HTML 折叠区采用脱敏投影。唯一可编辑流程及组件源码分别位于本包 flow.json 和 src/index.ts，构建版本不是第二份编辑来源。

草稿保存、构建、dry、实例绑定、真实 SOC 调用和原生报告下载各自提供不同证据；dry 必须零上游请求。当前逐轮画布草稿已通过公开保存入口保存并回读；未发布、未绑定，真实循环调度未验证；外部验收此前真实受理失败原始回执为`ai-soc-master/list_soc_asset` 400，OpenAPI匿名HTTP 502，不能解释为无资产或无能力。对外使用先核对当前实例来源和绑定版本，异步启动后按真实Run查询，未知启动结果不自动重放。未实施完整候选驱动循环、持久续问、监听/服务/采集绑定动作目录或主动探测。
