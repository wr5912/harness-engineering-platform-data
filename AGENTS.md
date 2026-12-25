# 数据仓研发

七仓集成时，从本仓启动 Codex 先读 `../AGENTS.md` 的「研发任务分流」，按控制仓路径读取相应 Skill。

先读 [README](README.md) 和目标目录入口。架构变更按[七仓退役治理](https://github.com/wr5912/hep-lab/blob/feat/PLATFORM-quasi-production-20261122/REVIEW.md#架构演进与退役治理)核对配置、数据和消费者。跨仓修改同时核对控制仓 AGENTS.md 与[七仓审查原则](https://github.com/wr5912/hep-lab/blob/feat/PLATFORM-quasi-production-20261122/REVIEW.md)。

- 维护版本化配置、MCP 分组和[组合编排](mcp/compositions/README.md)。固定来源使用可解析的 `business:<agent-id>@<commit>`。Harness、需求及验收归业务仓，工具归程序仓，管理方法归管理 HOME。
- 实例、业务控制、评测、MCP 登记与审计按[数据归属](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/docs/adr/0001-data-ownership.md)从权威服务读取。宿主生成运行投影。配置凭据由唯一所有者维护，平台内部密钥不注入业务实例。
- 管理助手经授权接口查询和回写。管理任务使用 `hep data task-files` 分配的 `manager-workspace/.tmp/<UUID>/{tmp,out}/`。整理文件前核实归属、活动任务和引用。
- LFX 节点及其业务模块使用 Python，执行 C-LFX-01。用 `hep data doctor` 检查目录。提交前复核差异、消费者和版本锁，运行 `hep check`。失败时按[检查规则](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/docs/adr/0002-checks.md)修复或登记有理由和期限的豁免。按授权推送并核对远端提交。

按[七仓文档原则](https://github.com/wr5912/hep-lab/blob/feat/PLATFORM-quasi-production-20261122/REVIEW.md#文档保留与退役)逐段精简本仓说明。配置与编排以声明和可执行合同为准，保留授权边界、结果含义与恢复条件。
