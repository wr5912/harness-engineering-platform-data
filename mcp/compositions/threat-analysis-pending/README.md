# 待办威胁研判

`analyze_pending_threat_incidents` 是原生计划投递的业务入口。调用方必须核对本次原生会话接纳的真实 Schedule 和已有投递绑定；不要把入口挂到普通对话工具目录。输入只接受 `{ "batch_size": 1 }`，不存在来自用户参数的计划身份、候选、连接目标或固定子版本。本包不创建或启动日程，不增加跨进程状态台账；原生 Run 只对同一执行标识防重，不等于跨实例对同一投递的全局锁。

## 登记配置

| 字段 | 值 |
| --- | --- |
| 组合 ID、`workflow` | `threat-analysis-pending` |
| `toolName`、`title` | `analyze_pending_threat_incidents`、`待办威胁研判` |
| `kind`、`engine`、`connectionId` | `workflow`、`lfx`、`platform-compositions` |
| `readonly` | `false`：当前编排直接只读，固定子编排继承既有认领和研判结果保存合同，不执行处置。 |
| `connections.correlate` | 沿用 `threat-analysis-runtime` 已绑定的关联事件 OpenAPI 来源 `ai-soc-correlate`；离线夹具单独注入。 |
| `options.fixedDependencies` | 只列一项，`compositionId: threat-analysis`；`versionId` 取 `analyze_threat_incident` 的真实已发布原生版本，不能省略、猜测或填占位。 |

当前见 [发布登记](composition.json)、[原生流程](flow.json) 和 [组件合同](src/index.ts)。受信 Schedule 桥先取得 Run 受理回执，再通过签名的业务会话接收冻结证据、提交研判结果并等待终态。父编排的连接绑定必须覆盖固定研判版本使用的全部连接。

## 选择与停点

固定 GET `get_correlate_incident_judge_pending`，读取前核对 GET 和冻结的来源指纹。以 `pageNum=1`、`pageSize=10`、`previewPriority=false` 开始，明确超限或截断时依次缩到 5、2、1 条并保序去重。只有本页有效候选均被明确拒领时才读下一页，本次最多查看前 100 条。空数组且表明无记录才算空表，缺列表、读到最小页仍超限、全是无效 ID 或其他读取失败均返回具体原因。

每次仅传 `{incident_id}` 给固定主编排，并核对父 Run、唯一同事件单项及其独立案内 Run。只有子项同时满足 `status=claim_failed`、`claim_status=rejected`、`skip_pending_candidate=true` 才记为 `skipped_claim_rejected` 并允许取下一个；不能仅按 409、异常或摘要文字判定。其余结果（含 `unknown` 或回执不明）最多一项，计入 `attempted`，不重试、不换领。批次 `status=completed` 表示已按规则停止，不等于研判成功；按 `attempted`、`completed`、`failed`、`stopped_reason` 和 `results` 判断。`drained` 表示本次已查范围内的候选已耗尽。

## 报告回读与验证

父回执 `run_id` 是平台 Run；各项 `run_id` 是独立案内标识，不能用案内标识查询独立平台 Run。固定子编排在准备阶段使用父 Run 进程内 `shared.threat_artifacts`，以 `report-<案内 run_id>` 暂存原 HTML；不经流程参数、JSON 快照或公开结果传递正文。父编排只针对唯一未跳过的同事件单项，核对父 Run、制品 ID、文件名、内容类型、UTF-8 字节数及 `sha256`，通过原生制品回调交给父 Run 归档。匹配时结果携带 `report` 描述，不携带 HTML；描述无效、原件缺失或校验不符时，不返回报告引用，使用 `report_status=not_saved` 标明本批次未保存原件，不重跑研判。

在良性隔离环境联验“首件拒领、次件有报告”时，用 `get_composition_artifact` 的 `{run_id: 父运行ID, artifactId: report.id}` 回读原件，核对唯一对应单项、UTF-8 字节数和 `sha256`。缺件不重建报告、不读子包私有目录。重复投递与多实例隔离应在原生业务入口用同一调度标识另验。

从本目录执行离线组件单测：`node --test tests/pending.test.mjs`。如已有锁定原生图运行器，令 `program_root` 指向程序根，使用其 Python 通过 `PYTHONPATH="$program_root/platform/mcp/lfx" "$HEP_LFX_PYTHON" -B tests/native_graph.py` 跑 [真实流程图回归](tests/native_graph.py)。列表、子研判和运行回调只用良性夹具，不访问真实安全运营服务。
