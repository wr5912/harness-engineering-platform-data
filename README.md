# 平台数据仓

七仓集成时，本仓位于 `hep-lab/harness-engineering-platform-data/`，由平台宿主管理。管理助手在同级的 `manager-workspace/` 开发业务资产，通过平台接口获取授权数据及单个编排的源码。

| 维护事项 | 入口 |
| --- | --- |
| 业务智能体来源与工作区范围 | [来源登记](registry/agents/) · [工作区声明](config/assistant-workspace.json) |
| 网关、登录与业务授权 | [业务接入](config/business-access.json) |
| 部署、依赖与镜像 | [环境声明](config/deployment.yaml) · [七仓来源锁](https://github.com/wr5912/hep-lab/blob/feat/PLATFORM-quasi-production-20261122/.hep/workspace.lock.yaml) |
| 工具分组、组合源码与当前制品 | [MCP 管理](mcp/README.md) |
| 评测与证据 | [数据归属](evolution/README.md) |

部署引用 `program:`、`data:`、`home:` 分别从程序仓、本仓及管理助手 HOME 解析。托管与独立交付按相同架构和构建基线核对标准 Runtime 的完整 Image ID。DSH 版本由程序仓的[来源锁](https://github.com/wr5912/harness-engineering-platform/blob/feat/PLATFORM-quasi-production-20261122/packages/runtime/hep-business-runtime/adapter/source.lock.json)确定。

从[集成工作区](https://github.com/wr5912/hep-lab/blob/feat/PLATFORM-quasi-production-20261122/README.md)加载环境，在本仓运行 `./.hep/hooks/hep-check`。独立检出可通过 `HEP_CHECK_HOME` 指向已安装的检查包。
