# 工具组合编排

组合登记以 [`../compositions.json`](../compositions.json) 为唯一入口，当前状态由 `hep mcp catalog` 从组合定义计算。各组合的定义、实现、当前发布制品和测试材料保存在对应目录中。

管理页面和管理助手按编排 ID 从平台查询当前状态及相应源码。宿主从 `<id>/composition.json` 读取登记，以当前发布的 `flowDigest` 定位冻结制品。有运行 ID 时通过平台查询该次运行及其产物。在数据工作树运行以下命令盘点目录和依赖闭包。

```bash
node mcp/validate-catalog.mts --json
```

没有 `composition.json` 的目录在盘点中显示为 `unregistered`。`published`、`draft`、依赖闭包、LLM 需求、外部依赖和副作用以清单字段为准。

## 发布版本

LFX Code 节点及其调用的业务函数和共用模块全部使用 Python。节点保留接收输入、调用模块和返回结果的短代码，通过 `hep_lfx.business("模块名")` 显式使用冻结模块。平台宿主管理 MCP 连接、Run 和产物交付。`hep check --strict --id C-LFX-01` 核对当前草稿、嵌套节点及共用代码，发布入口执行同一校验并核对固定子组合。

在 `flow.json` 的 `metadata.hep.contract` 声明 `schemaVersion: 1`、输入输出 Schema 和 `responseMode`。`metadata.hep.modules` 显式登记 Python 业务模块，组合内模块使用相对路径，跨组合公共源码使用 `@mcp/shared/` 路径。`complete` 返回同步业务结果，`accepted` 先返回运行受理回执。

每个编排只保存当前发布或当前正在编辑的草稿。编辑当前发布前先下架并转为草稿，需核对在途调用和已发布的父编排引用。平台用同一候选完成试跑和发布，把合同、流程、Python 源码和固定子组合写入按 `flowDigest` 寻址的当前制品。父子组合在同一批次核对固定依赖后生效。发布替换草稿，`publishedVersionId` 与唯一的发布记录对应。已发布编排的在仓源码须与当前制品对应。旧版本登记及其冻结制品一并清理。每次 Run 的结果、回执和产物按原运行 ID 查询，归运行存储管理。

Python 叶子编排可在 `metadata.hep.operations` 按连接别名列出允许调用的操作。省略整个声明时按完整目录核对。声明后，未列出的连接仅保留来源指纹，宿主限制目录查询、详情和调用，发布只核对实际依赖的操作。

威胁取证和提交共用 `mcp/shared/threat-judgement/` 的证据合同和六个来源指纹。提交只依赖研判成功与失败两条回写操作。增删操作时同步核对两份声明和 Python 调用，重新冻结受影响的编排并运行成对合同及 LFX 回归。
