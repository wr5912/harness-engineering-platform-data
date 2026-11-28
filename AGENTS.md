# 数据工作区协作

本仓保存业务 Agent 来源登记、当前配置、实例状态、运行证据，以及用户配置的 MCP 服务和组合编排。业务智能体当前需求、定义、验收标准与主线 Harness 由 business-agents 唯一维护；本仓不保存业务 Harness 副本、旧 Experiment/Candidate 或旧评测输入。程序与 MCP 框架属于 harness-engineering-platform；管理方法、身份和 Skill 属于 platform-manager-dsh-home。Harness 保持文件形式，不存数据库。

管理助手仅绑定父目录 `manager-workspace/` 一个原生工作区，两个子仓仅作为业务目标；业务工作区契约见 `config/assistant-workspace.json`，只允许本数据仓和已登记的 business-agents 作为业务目标。身份和技能仍由原生 DSH HOME 装载，程序仓只作为工具实现来源。研发工具阅读这些资料不切换成业务角色；运行身份以 HOME 的 AGENTS.md 为准。

修改当前配置或来源引用时同步直接消费者，来源必须是可解析的 `business:<agent-id>@<commit>`。不兼容旧来源、旧评测和无法对应 business-agents 的数据不得重新接入。配置和凭据可一同纳入 Git。会话、缓存和依赖保持本地忽略。

先读 README.md 与目标目录入口，只检查受影响的文件合同及实际装载。跨仓事项查阅父工作区 AGENTS.md（存在时）；不要假设开发工具自动继承父仓指令。提交前核对 diff、必要版本锁及实际验证范围。

用户要求提交代码时，完成验证后提交到 `main` 并推送到约定远端，再核对远端提交。
