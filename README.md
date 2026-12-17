# harness-engineering-platform-data

Harness 工程平台的数据工作区，保存业务 Agent 来源登记、当前配置、运行证据与 MCP 编排。管理助手 Harness 位于 DSH HOME 仓库，业务设计、验收与 Harness 资产位于业务仓。 [DSH HOME](https://github.com/wr5912/platform-manager-dsh-home) · [business-agents](https://github.com/wr5912/business-agents)

平台运行环境使用 Node.js `^24.22.3 || >=26.13.1`、Python 3.10+。平台与业务实例共用[程序仓的 DSH 来源锁](../../harness-engineering-platform/packages/runtime/hep-business-runtime/adapter/source.lock.json)，部署配置只选择目标架构，不另行声明 DSH 版本。启动与依赖准备见[程序仓说明](https://github.com/wr5912/harness-engineering-platform/blob/main/README.md#快速启动)。

在数据仓运行 `./.hep/hooks/hep-check` 校验部署定义、LFX 业务 Python 合同及本仓其他已登记规则。独立检出可通过 `HEP_CHECK_HOME` 使用已安装的检查包。

- [业务 Harness 来源登记](registry/agents/)
- [五仓版本锁定](../../.hep/workspace.lock.yaml)
- [管理助手业务工作区契约](config/assistant-workspace.json)
- [评测数据权威与历史证据](evolution/)
- [当前配置](config/)
- [业务接入](config/business-access.json) 定义业务网关和操作授权。网关自动公开入口按平台当前公开主机名和网关端口生成。平台分组操作以 `/mcp/groups/<id>/v2` 引用保存。
- [部署环境与原生配置引用](config/deployment.yaml)：定义目标架构、离线资源位置、已有配置引用和 `runtimeEnvironment` 托管公开运行参数和 `buildEnvironment` 冷构建下载源；由程序仓解析，控制仓统一打包。`program:`、`data:`、`home:` 分别相对程序仓、数据仓和管理 HOME。连接凭据仍使用原生 HOME 配置。
  标准 Runtime 构建读取版本化的 Debian 快照，npm 和 pip 可使用部署环境指定的下载源。
  `platform.imageArchive` 是同架构托管和独立交付的共享镜像来源。独立资源中的 `images/dsh-runtime.tar` 为同一 Image ID 的归档副本，C-DEP-07 检查部署配置。
- [MCP 管理](mcp/README.md)
