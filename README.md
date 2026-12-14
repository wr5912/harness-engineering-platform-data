# harness-engineering-platform-data

Harness 工程平台的数据工作区，保存业务 Agent 来源登记、当前配置、运行证据与 MCP 编排。管理助手 Harness 位于 [DSH home 仓库](https://github.com/wr5912/platform-manager-dsh-home)，业务设计、验收与 Harness 资产位于 [business-agents](http://172.16.138.233/ai-soc/business-agents)。

平台运行环境使用 Node.js `^24.22.3 || >=26.13.1`、Python 3.10+。平台与业务实例共用[程序仓的 DSH 来源锁](../../harness-engineering-platform/runtime/adapters/dsh-container/source.lock.json)，部署配置只选择目标架构，不另行声明 DSH 版本。启动与依赖准备见[程序仓说明](https://github.com/wr5912/harness-engineering-platform/blob/main/README.md#快速启动)。

- [业务 Harness 来源登记](registry/agents/)
- [五仓版本锁定](../../.hep/workspace.lock.yaml)
- [管理助手业务工作区契约](config/assistant-workspace.json)
- [当前评测运行数据](evolution/)
- [当前配置](config/)
- [业务接入](config/business-access.json) 定义业务网关和操作授权。网关自动公开入口按平台当前公开主机名和网关端口生成。平台分组操作以 `/mcp/groups/<id>/v2` 引用保存。
- [部署环境与原生配置引用](config/deployment.yaml)：定义目标架构、离线资源位置、已有配置引用和 `runtimeEnvironment` 托管公开运行参数和 `buildEnvironment` 冷构建下载源；由程序仓解析，控制仓统一打包。`program:`、`data:`、`home:` 分别相对程序仓、数据仓和管理 HOME。连接凭据仍使用原生 HOME 配置。
  需要新建标准 Runtime 镜像时，打包进程优先使用这里设置的 `HEP_APT_MIRROR`、`HEP_NPM_REGISTRY` 和 `HEP_PIP_INDEX_URL`。
- [MCP 管理](mcp/README.md)
