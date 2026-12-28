# 历史事件研判报告

`get_threat_judgement_report` 同步返回一次只读查询结果。输入只接受 `incident_id`（`INC-YYYYMMDD-NNNNNN`）和 `judgement_id`（从同一事件可见记录取得的原字符串，不猜号、不转数字；限安全路径段，最长 256 字符）。不重跑研判，不调用模型，不写 SOC，不转读其他事件或运行的报告。

## 读取与校验

按[登记合同](../../compositions/threat-judgement-report/composition.json)和[读取实现](../../compositions/threat-judgement-report/src/history_report.py)核对两项 GET 的主体、授权与连接指纹。

1. 先查指定事件的可见列表，原字符串 ID 必须唯一匹配。事件冲突、明确续页或截断、数量不符、结构不明或业务拒绝时停止。`not_visible_in_list` 只表示本次未见。
2. 同一连接只取一份 `text/html` 文本，验证文档起始标记及 1 MiB 上限。匹配项给出 `reportBytes` 时先验证范围，读取后比对 UTF-8 长度。缺少长度时不能声称完成此项核对。单项读取含发现限时 30 秒，不自动重试。
3. 业务结果须为 `status=completed` 且 `complete=true`。失败只返回受限原因，无报告。按同一 `run_id` 读取 `artifactId=report`，用 `summary.bytes` 和 `summary.sha256` 核对适配器交付的 UTF-8 文本。`summary.soc_report_bytes` 仅表示通过了同记录长度核验，适配器解码和凭据替换会影响字节。

## 证据范围与草稿

托管下载须核对主体、实例、会话和制品权限，保留浏览器实际保存的字节与摘要。正文按不可信文件交付，禁止回显、自动执行或移到共享工作区。管理侧归档与卡片只能证明各自环节。

## 离线复验

从七仓根目录运行[离线用例](../../tests/threat-judgement-report/)，核对列表、正文、交付及分支终点。真实数据与调用者权限另验。

```bash
source ./tools/hep-env.sh --inherit
cd harness-engineering-platform
suite=../harness-engineering-platform-data/mcp/tests/threat-judgement-report
node --import ./tests/support/composition-fixtures.mjs --test \
  "$suite/report.test.mjs" "$suite/report-native.test.mts"
```
