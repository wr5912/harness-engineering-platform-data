"""把同一 Run 的冻结范围与巡检证据生成交付产物。"""

import base64
import hashlib
import html
import json
import re

from hep_lfx import business


LABELS = {
    "status": "设备状态", "baseline": "基线", "reachability": "可达性",
    "vulnerabilities": "漏洞", "routine": "常规巡检", "deep": "深度巡检",
    "normal": "正常", "abnormal": "异常", "failed": "失败", "unknown": "未知",
    "not_applicable": "不适用", "completed": "已完成", "incomplete": "结果不完整",
}
SENSITIVE_FIELD = re.compile(r"password|passwd|token|api.?key|secret|private.?key|credential|authorization|cookie", re.I)
REPORT_STYLE = """
body{background:#f5f7fb;color:#182a40;font:15px/1.65 system-ui,sans-serif}
main{max-width:1080px;margin:24px auto;padding:0 24px}
section{background:white;border:1px solid #d7e1eb;border-radius:10px;margin:16px 0;padding:12px 20px}
table{width:100%;border-collapse:collapse}
td,th{padding:7px 10px;text-align:left;border-bottom:1px solid #e1e9f1;overflow-wrap:anywhere}
pre{white-space:pre-wrap;overflow-wrap:anywhere}
"""
DATA_ISLAND = re.compile(
    r'(<script\b(?=[^>]*\sid=["\']inspection-data["\'])(?=[^>]*\stype=["\']application/json["\'])[^>]*>)(.*?)(</script>)',
    re.IGNORECASE | re.DOTALL,
)
INLINE_SCRIPT = re.compile(r"<script\b([^>]*)>(.*?)</script>", re.IGNORECASE | re.DOTALL)
SCRIPT_DATA = re.compile(r'\btype=["\']application/json["\']', re.IGNORECASE)
EXTERNAL_SCRIPT = re.compile(r"\bsrc\s*=", re.IGNORECASE)
JSON_HTML_ESCAPE = str.maketrans({char: f"\\u{ord(char):04x}" for char in "<>&\u2028\u2029"})


def label(key, fallback="未提供"):
    return LABELS.get(str(key), str(key) if key else fallback)


def redact(value):
    if isinstance(value, dict):
        return {key: redact(item) for key, item in value.items() if not SENSITIVE_FIELD.search(key)}
    if isinstance(value, list):
        return [redact(item) for item in value]
    if isinstance(value, str):
        return business("scope").PRIVATE_TEXT.sub(r"\1=[已脱敏]", value)
    return value


def sections(result):
    if isinstance(result.get("checks"), dict):
        return list(result["checks"].items())
    return [(result["kind"], result)]


def identity(record):
    if record.get("srcIp") or record.get("dstIp"):
        return f'{record.get("srcIp") or "未提供"} → {record.get("dstIp") or "未提供"}'
    return str(record.get("hostname") or record.get("ip") or record.get("assetId") or record.get("ruleName") or "未提供")


def numbers(check):
    values = check.get("counts") or {}
    return "，".join(f"{label(key)} {values[key]}" for key in business("summary").STATUSES if key in values)


def report_metadata(data):
    scope = data.get("scope") or {}
    connections = (data.get("source") or {}).get("connections") or []
    return {
        "运行编号": data.get("run_id"), "生成时间": data.get("generated_at"),
        "执行状态": label(data.get("execution_status")), "结果状态": label(data.get("status")),
        "冻结资产数": scope.get("count"), "数据来源": "、".join(item["connectionId"] for item in connections),
    }


def record_rows(check):
    return [(identity(item), label(item.get("status")), item.get("reasonCode"), item.get("message"),
             item.get("recommendation")) for item in check.get("items") or []]


def as_text(value):
    return str(value) if value not in (None, "") else "未提供"


def as_markdown(value):
    return as_text(value).replace("|", "\\|").replace("<", "&lt;").replace(">", "&gt;").replace("\n", " ")


def table_rows(check):
    yield ("对象", "判定", "依据代码", "结果说明", "后续建议")
    yield from record_rows(check)


def markdown(data, detailed):
    text = [f'# {label(data["kind"])}报告', ""]
    text.extend(f"- {title}：{as_markdown(value)}" for title, value in report_metadata(data).items())
    for name, check in sections(data):
        status = label(check.get("status"))
        text.extend(["", f"## {label(name)}", "", f"状态：{status}"])
        if numbers(check):
            text.append(numbers(check))
        if check.get("error"):
            text.append(as_markdown(check["error"]))
        if check.get("items"):
            rows = list(table_rows(check))
            text.extend(["", "| " + " | ".join(rows[0]) + " |", "| --- | --- | --- | --- | --- |"])
            text.extend("| " + " | ".join(map(as_markdown, row)) + " |" for row in rows[1:])
        if detailed and check.get("items"):
            text.extend(["", "### 证据", "", "```json", evidence_json(check["items"]), "```"])
    text.extend(["", "结论依据当前 SOC 回执；路径计算和策略查询未执行主动探测。", ""])
    return "\n".join(text)


def evidence_json(value):
    return json.dumps(value, ensure_ascii=False, indent=2).replace("`", "\\u0060")


def escaped(value):
    return html.escape(as_text(value))


def html_table(check):
    def render_row(row, tag):
        return "<tr>" + "".join(f"<{tag}>{escaped(value)}</{tag}>" for value in row) + "</tr>"
    rows = list(table_rows(check))
    return ("<table><thead>" + render_row(rows[0], "th") + "</thead><tbody>"
            + "".join(render_row(row, "td") for row in rows[1:]) + "</tbody></table>")


def html_report(data):
    title = escaped(f'{label(data["kind"])}报告')
    metadata = "".join(f"<dt>{escaped(key)}</dt><dd>{escaped(value)}</dd>" for key, value in report_metadata(data).items())
    body = [f"<h1>{title}</h1><section><dl>{metadata}</dl></section>"]
    for name, check in sections(data):
        body.append(f'<section><h2>{escaped(label(name))}</h2><p>{escaped(label(check.get("status")))} {escaped(numbers(check))}</p>')
        if check.get("error"):
            body.append(f'<p>{escaped(check["error"])}</p>')
        if check.get("items"):
            body.append(html_table(check))
            body.append(f'<details><summary>证据</summary><pre>{escaped(evidence_json(check["items"]))}</pre></details>')
        body.append("</section>")
    scope = data.get("scope") or {}
    body.append(f'<section><h2>冻结范围</h2><pre>{escaped(evidence_json(scope))}</pre></section>')
    body.append("<p>结论依据当前 SOC 回执；路径计算和策略查询未执行主动探测。</p>")
    return (f'<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>{title}</title><style>{REPORT_STYLE}</style>'
            f'<body><main>{"".join(body)}</main></body></html>')


def pinned_inspection_html(result, source):
    template = json.loads(source)
    body = template["html"]
    digest = hashlib.sha256(body.encode()).hexdigest()
    if digest != template["sha256"]:
        raise ValueError("巡检报告模板与固定来源摘要不一致")
    scripts = [(attributes, code) for attributes, code in INLINE_SCRIPT.findall(body) if not SCRIPT_DATA.search(attributes)]
    if len(scripts) != 1:
        raise ValueError("固定巡检模板需要唯一的展示脚本")
    attributes, code = scripts[0]
    if EXTERNAL_SCRIPT.search(attributes) or not code or "\r" in code:
        raise ValueError("固定巡检模板的展示脚本不符合合同")
    code_digest = base64.b64encode(hashlib.sha256(code.encode()).digest()).decode("ascii")
    csp = (f'<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'sha256-{code_digest}\'; '
           "style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'" + '">')
    provenance = (f'<meta name="report-template-source" content="{escaped(template["source"])}">'
                  f'<meta name="report-template-sha256" content="{digest}">')
    islands = list(DATA_ISLAND.finditer(body))
    if len(islands) != 1 or islands[0][2] != "__SECURITY_INSPECTION_DATA__":
        raise ValueError("固定巡检模板数据入口不一致")
    payload = json.dumps({"data": result, "mode": "report"}, ensure_ascii=False, separators=(",", ":")).translate(JSON_HTML_ESCAPE)
    if len(payload.encode()) > 24 * 1024 * 1024:
        raise ValueError("报告完整展示数据超过限制，未截断交付")
    body = DATA_ISLAND.sub(lambda match: match[1] + payload + match[3], body)
    body, heads = re.subn(r"<head>", lambda match: match[0] + csp + provenance, body, flags=re.IGNORECASE)
    if heads != 1 or len(body.encode()) > 32 * 1024 * 1024:
        raise ValueError("固定巡检模板结构或报告大小超出合同")
    return body


def artifact(identity, filename, media, body):
    return {"id": identity, "filename": filename, "contentType": media, "body": body}


def artifacts(result, _config, _context, template=None):
    enriched = {**result, "generated_at": business("scope").now()}
    visible = redact(enriched)
    parent = enriched["kind"] in ("routine", "deep")
    markdown_type = "text/markdown; charset=utf-8"
    report = html_report(visible) if template is None else pinned_inspection_html(visible, template)
    outputs = [
        artifact("report", "inspection-report.html", "text/html; charset=utf-8", report),
        artifact("details", "inspection-details.json", "application/json", json.dumps(enriched, ensure_ascii=False, indent=2)),
        artifact("chat", "inspection-chat.md" if parent else "inspection-report.md", markdown_type, markdown(visible, not parent)),
    ]
    if parent:
        outputs.append(artifact("markdown", "inspection-report.md", markdown_type, markdown(visible, True)))
    return outputs
