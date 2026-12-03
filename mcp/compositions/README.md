# 工具组合编排

组合登记以 [`../compositions.json`](../compositions.json) 为唯一入口，当前状态由 `hep mcp catalog` 从当前组合定义计算。各组合的定义、实现、版本和测试材料只保存在对应目录中。

已知 ID 时直接读取 `<id>/composition.json`；固定发布快照从该对象登记的版本定位。有运行 ID 时查询该次运行，按需取对应产物。需要盘点或检查依赖闭包时，运行以下命令生成完整清单。

```bash
python3 mcp/validate_catalog.py --json
```

没有 `composition.json` 的目录会标记为 `unregistered`，不会被平台组合目录加载。`published`、`draft`、依赖闭包、LLM 需求、外部依赖和副作用以清单字段为准；历史 Run 与历史资料保持原样。
