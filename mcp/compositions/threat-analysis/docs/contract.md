# 威胁事件研判

`analyze_threat_incident` 接收 `incident_id` 或 `incident_ids`（1–10 件），二选一。事件号原样使用，按输入顺序去重、逐件执行。事件范围和模型路由在认领前固定，不能从用户参数覆盖来源、模型、阈值或写入身份。

- 核对六个已登记的 SOC 来源、必需操作和 `options.analysisModel` 后才认领。三个写入操作的 HTTP 方法、路径和必需顶层参数须与当前目录合同完全一致：认领事件号是字符串路径参数，不放入 JSON 正文；终态使用同一字符串研判号及对象正文。同名目录不唯一、路径或参数不匹配时，整批在认领前停止。模型路由沿用目标业务原有的有效模型和推理档位，不回退到管理会话的模型。所有取证只读取同案已有记录；`search_event` 虽用 POST，仍只读。
- 认领只派发一次。只有确定认领成功并得到案内研判号才继续；明确拒绝与无回执分别标记。不确定时停止本案，不补发认领或终态。名单快判不发模型请求；完整路径使用同一份冻结证据。后置规则建议沿用业务阈值 `confidence_score < T`，规则和处置均不执行。
- 业务结果校验与是否生成结论独立。结果回写与失败回写互斥，终态至多派发一次。即使 SOC 回写失败或未知，若已经生成可核验的原件，仍尝试同次归档；反过来，归档不证明 SOC 已收到。

## 读回同次结果

受理时记录平台 `run_id`，只查询该运行。`get_composition_run` 是有界摘要；逐事件回执通过该 Run 声明的 `get_composition_details` 根节点取得。每件的 `run_id` 是案内标识，不是另一个平台 Run。将原平台 `run_id` 和该件的 `report.id` 传给 `get_composition_artifact`，核对文件名、类型、UTF-8 字节数和 SHA-256。归档和网页下载是两项验证，不替代彼此；缺原件或校验不符时不重绘、不造地址。

## 固定算法与验收

[算法包](../src/algorithms.generated.json) 从业务源码提取。`candidate: true` 只表示当前工作树候选，`base_commit` 不是该候选已经入库或发布的提交。发布前从经批准的完整业务提交生成并核对闭包。同步命令在数据仓根执行：

```bash
node mcp/compositions/threat-analysis/src/sync-algorithms.mjs ../business-agents --check candidate
```

[纵向回归](../../../extensions/security-operations/tests/threat-native-runtime.test.mjs) 使用锁定的执行器、真实节点和本地算法，仅外部 SOC 及模型使用良性盘点回执。它核对一次写入和报告原件，不替代实际模型、SOC 或浏览器验收。实际验收先确认联调实例和扩展摘要、固定草稿的发现结果及真实文件交付能力，再从「威胁事件通知」选已获准且仍待研判的事件，只提交一次。以本次案内记录核对结论、校验、SOC 回写与网页实下文件；未取得回执先只读核对，不通过更换事件补做。
