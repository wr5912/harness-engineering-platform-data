# 历史事件研判报告

`get_threat_judgement_report` 同步返回一次只读查询结果。输入只接受 `incident_id`（`INC-YYYYMMDD-NNNNNN`）和 `judgement_id`（从同一事件可见记录取得的原字符串，不猜号、不转数字；限安全路径段，最长 256 字符）。不重跑研判，不调用模型，不写 SOC，不转读其他事件或运行的报告。

## 读取与校验

1. 通过已登记连接 `ai-soc-correlate` 的 `createSoc` / `lfxAdapter`，核对当前 GET 合同和连接指纹，读取 `get_correlate_incident_judgements {incidentId}`。事件资源限定范围；列表须恰好有一条同一原始字符串 `judgementId`，任何明示的 `incidentId` 都必须与输入一致。重复、异事件、未知结构或业务拒绝不读取报告。
2. 当前目录的该资源模板只声明路径参数 `incidentId`，没有分页参数；不添加虚构的页号或游标。发现显式续页、截断或总数不符时停止。`not_visible_in_list` 只表示本次返回的可见列表没有匹配，不证明记录不存在。
3. 仅核对通过后，仍走同一连接读取 `get_correlate_incident_judgement_report {judgementId}`，只接受适配器返回的单一 `text/html` 文本资源和 HTML 文档起始标记。若匹配的研判记录明确给出 `reportBytes`，零值、非法值或超过 1 MiB 时不发正文请求，非零有效值须与取回正文的 UTF-8 字节数一致。未提供长度的历史记录仍可按正文校验，不声称已与 SOC 记录核对字节数。单项读取含发现限 30 秒，不自动重试。不解析或执行 HTML，不在对话、节点输出或进度中回显正文。
4. 以业务结果 `status=completed`、`complete=true` 为成功条件，不能只看外层 Run 是否完成。用同一 `run_id` 和 `artifactId=report` 调用 `get_composition_artifact` 读取正文。UTF-8 正文不经编排改写，限 1 MiB，与 SOC 正式回写上限一致；超限拒绝、不截断；用 `summary.bytes` 和 `summary.sha256` 复核保存正文，`summary.soc_report_bytes` 仅在与同一 SOC 记录的字节数核对一致时出现。摘要以适配器交付的 UTF-8 文本计算，不等同上游网络原始字节（适配器解码并按平台规则替换凭据）。按不受信的原始文件处理，不将文件内嵌到对话或自动打开。失败结果只返回身份、阶段、操作和有限原因，不生成报告。

## 证据范围与草稿

已核对目录中的两个 GET 模板及字符串路径参数；报告目录 MIME 的默认 `application/json` 不是正文 MIME。资源 `{contents:[{uri,mimeType,text}]}` 与工具文本 `{content:[{type:"text",text}]}` 是适配器已有的包装，后者只兼容列表。列表解码保守复用现有 SOC 对明示数组（裸数组或带明确成功码的 `data`；列表对象字段 `records`、`rows`、`list`）的投影，并用既有研判 ID 字段 `judgementId` 做字符串匹配。已在管理入口读到真实 `data` 数组（字符串 `judgementId` 和同一 `incidentId`），并通过编排读取 `text/html` 原件；不据此推定上游无隐式限量。业务会话的身份可见性与浏览器下载要分别验证；`readonly` 标注本身不授权，也不证明上游做了终端用户级隔离。

登记与固定版本见本包 [composition.json](../../compositions/threat-judgement-report/composition.json)。对受控业务，仅在原生授权确认两项 GET 都按读操作放行且按正确身份取数后验收；不要为联调自行放行。托管会话的下载入口还须核对当前主体对同一实例、会话和制品的访问权限，并能保留浏览器实际保存文件的字节和摘要证据。原生文件卡片或管理侧归档回执不代替该证据；不得把会话文件移入共享任务工作区或改用不校验会话的下载路由。

## 离线复验

从管理工作区运行（不连 SOC、不用凭据）：

```bash
source ../tools/hep-env.sh --inherit
suite=harness-engineering-platform-data/mcp/compositions/threat-judgement-report/tests
"$HEP_NODE" --disable-warning=MODULE_TYPELESS_PACKAGE_JSON --test "$suite/report.test.mjs"
PYTHONDONTWRITEBYTECODE=1 PYTHONPATH="$HARNESS_PROGRAM_ROOT/platform/mcp/lfx" \
  "$HEP_LFX_PYTHON" -m unittest discover -s "$suite" -p test_lfx.py -v
```

前者验证业务组件及制品，后者用锁定的官方图运行时和内存回调验证实际流程分支；两者均不证明实际业务数据与调用者权限。
