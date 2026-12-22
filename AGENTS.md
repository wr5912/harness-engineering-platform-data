# 数据工作区协作

本仓维护业务 Agent 来源登记、部署和站点定义、MCP 组合编排。实例与端口、Run 与评测、MCP 登记与凭据、审计等运行事实按域迁入 PostgreSQL，归属和切换顺序见[ADR-0001](../harness-engineering-platform/docs/adr/0001-data-ownership.md)。业务智能体当前需求、定义、验收标准与主线 Harness 由 business-agents 唯一维护；本仓不保存业务 Harness 副本、旧 Experiment/Candidate 或旧评测输入。程序与 MCP 框架属于 harness-engineering-platform；管理方法、身份和 Skill 属于 platform-manager-dsh-home。Harness 保持原生文件形式。

本仓位于集成根，平台通过 MCP 和数据服务访问其运行数据。管理助手绑定同级的 `manager-workspace/`，工作区内的授权业务仓由 `config/assistant-workspace.json` 定义。身份和技能由原生 DSH HOME 装载，程序仓提供工具实现。

【判断】修改当前配置或来源引用时同步直接消费者，来源必须是可解析的 `business:<agent-id>@<commit>`。不兼容旧来源、旧评测和无法对应 business-agents 的数据不得重新接入。配置和凭据可一同纳入 Git。每份凭据仅有一个所有者，数据库口令和网关共享 Token 等平台内部密钥不注入业务实例。会话、缓存和依赖保持本地忽略。

先读 README.md 与目标目录入口，只检查受影响的文件合同及实际装载。跨仓事项查阅父工作区 AGENTS.md（存在时）；不要假设开发工具自动继承父仓指令。提交前核对 diff、必要版本锁及实际验证范围。按用户授权提交和推送，推送后核对约定远端。

本仓的生成投影、回执和运行记录沿用所属工具的 `.hep/state/` 或运行权威。管理任务的中间文件与临时下载件位于 `manager-workspace/.tmp/<UUID>/{tmp,out}`，由程序仓 `hep data task-files` 管理。整理已有资料前核对真实归属、活动任务和引用，按授权逐项处理。

完成任务前运行 `hep check`。检查失败先修复或登记附理由、期限的豁免，见[ADR-0002](../harness-engineering-platform/docs/adr/0002-checks.md)。

现行组合目录用 `hep data doctor` 核对。研发指引、工作区锁、生成物与运行记录中的凭据见 C-AGENTS-01、C-SSOT-01、C-SSOT-06、C-SEC-01。

LFX Code 节点及其调用的全部业务代码，包括共用模块，统一使用 Python。模块登记和本地阻断检查见 [组合编排](mcp/compositions/README.md) 和 C-LFX-01。
