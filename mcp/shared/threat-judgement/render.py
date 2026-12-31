"""将核对后的研判结果写入固定 HTML 报告。"""

import html
import json
import re

from hep_lfx import resource


EMPTY = "本次结果未列出"


def present(value):
    return value is not None and value != ""


def text(value):
    if isinstance(value, (dict, list)):
        return json.dumps(value, ensure_ascii=False)
    return "未提供" if value is None else str(value)


def escape(value):
    return html.escape(text(value))


def multiline(value):
    return escape(value).replace("\n", "<br>")


def heading(value):
    return f"<h2>{value}</h2>"


def field(label, value):
    return f"<p><strong>{label}：</strong> {escape(value)}</p>"


def note(value):
    return f'<p class="section-note">{escape(value)}</p>'


def paragraph(value):
    return f"<p>{multiline(value)}</p>"


def table(headers, rows, widths=None):
    if not rows:
        return paragraph(EMPTY)
    cols = ""
    if widths:
        cols = "<colgroup>" + "".join(f'<col style="width:{width}">' if width else "<col>" for width in widths) + "</colgroup>"
    header = "".join(f"<th>{escape(value)}</th>" for value in headers)
    body = "".join("<tr>" + "".join(f"<td>{multiline(value)}</td>" for value in row) + "</tr>" for row in rows)
    return f'<div class="table-wrap"><table>{cols}<thead><tr>{header}</tr></thead><tbody>{body}</tbody></table></div>'


def color(verdict):
    return {"误报": "benign", "真实告警": "danger"}.get(verdict, "uncertain")


def hero(run, analyzed_at):
    raw = run["result"]
    time = re.sub(r"\+00:00$", "", analyzed_at.strip()).replace("T", " ").replace("Z", "") if analyzed_at else ""
    rows = (("研判结论", raw["verdict"]), ("研判时间", f"{time} UTC" if time else "未记录"),
            ("事件 ID", run["incident_id"]), ("置信度", raw.get("confidence_score")))
    cards = []
    for label, value in rows:
        extra = " verdict" if label == "研判结论" else ""
        cards.append(f'<div class="kv-row"><span class="kv-label">{label}</span><span class="kv-value{extra}">{escape(value)}</span></div>')
    return (f'<section class="hero {color(raw["verdict"])}"><div class="hero-meta">{"".join(cards)}'
            '</div><div class="hero-summary"><div class="verdict-label">推理摘要</div>'
            f'<p class="hero-summary-text">{multiline(raw["reasoning_summary"])}</p></div></section>')


def metrics(run):
    raw = run["result"]
    facts, claims, counter = (raw[key] for key in ("verified_facts", "key_claims", "counter_evidence"))
    rows = (("已观察事实", len(facts)), ("研判主张", len(claims)), ("反向证据", len(counter)),
            ("证据引用", sum(len(item["evidence"]) for item in claims)), ("取证来源", len({row["source"] for row in facts if row["source"]})),
            ("MCP 调用", run.get("mcp_calls")), ("MCP 失败", run.get("mcp_failures")))
    return '<section class="metrics">' + "".join(f'<div class="metric"><b>{escape(value)}</b><span>{label}</span></div>' for label, value in rows) + '</section>'


def chain_view(raw):
    chain = raw["attack_chain_speculation"]
    nodes = []

    def add(kind, badge, description, refs):
        cited = f"<small>{escape(refs)}</small>" if refs else ""
        nodes.append(f'<div class="node {kind}"><b>{len(nodes) + 1} · {badge}</b><small>{escape(description)}</small>{cited}</div>')

    for step in chain["observed_path"]:
        add("observed", "事实", step["description"], "引用 " + "、".join(step["fact_refs"]) if step["fact_refs"] else "")
    for step in chain["possible_next_steps"]:
        add("speculative", "推测", step["description"], " · ".join(filter(present, (step.get("technique"), step.get("technique_name")))))
    facts = {row["id"]: row["fact"] for row in raw["verified_facts"]}
    cards = []
    for ref in chain["supporting_evidence"]:
        reason = f'<div class="action-reason">{escape(facts[ref])}</div>' if ref in facts else ""
        cards.append(f'<div class="action-card"><div class="action-title">攻击链依据 · {escape(ref)}</div>{reason}</div>')
    arrow = '<span class="arrow">➜</span>'
    path = f'<div class="path">{arrow.join(nodes)}</div><div class="chain-legend">蓝色：已观察事实　灰色虚线：可能的下一步（推测，尚未观察到）</div>' if nodes else note(EMPTY)
    return path + (f'<div class="action-list">{"".join(cards)}</div>' if cards else "")


def appendix(claims):
    cards = []
    for claim in claims:
        for row in claim["evidence"]:
            title = f'证据引用 {len(cards) + 1} · {text(row["source"])} · {text(row["field"])}'
            note_text = f'关联主张：{text(claim["claim"])}'
            if present(claim["result"]):
                note_text += f'（判断：{text(claim["result"])}）'
            cards.append(f'<div class="appendix-item"><div class="appendix-title">{escape(title)}</div>'
                         f'<div class="evidence">{escape(row["value"])}</div><p class="appendix-note">{escape(note_text)}</p></div>')
    return f'<div class="appendix">{"".join(cards)}</div>' if cards else note(EMPTY)


def action_cards(actions):
    if not actions:
        return note(EMPTY)
    cards = []
    for row in actions:
        target, priority, action, reason = (row.get(key) for key in ("target", "priority", "action", "reason"))
        css = priority.lower() if priority in ("P1", "P2", "P3") else "unknown"
        badges = []
        if isinstance(target, dict):
            if target.get("host_name"):
                badges.append(f'主机 {text(target["host_name"])}')
            if target.get("ip"):
                port = f':{text(target["port"])}' if target.get("port") else ""
                badges.append(f'{text(target["ip"])}{port}')
            if target.get("asset_id"):
                badges.append(f'资产ID {text(target["asset_id"])}')
        elif target:
            badges.append(target)
        labels = "".join(f'<span class="badge">{escape(label)}</span>' for label in badges)
        rendered_badges = f'<div class="target-badges">{labels}</div>' if badges else ""
        detail = f'<div class="action-reason">{escape(reason)}</div>' if present(reason) else ""
        cards.append(f'<div class="action-card"><div class="action-head"><span class="priority {css}">{escape(priority)}</span>'
                     f'<div class="action-title">{escape(action)}</div></div>{rendered_badges}{detail}</div>')
    return f'<div class="action-list">{"".join(cards)}</div>'


def rule_cards(rows):
    if not rows:
        return field("规则建议", "本轮未列出规则优化建议；不据此认定规则无需优化或建议阶段成功。")
    return "".join(field("规则层级", row["rule_level"]) + field("优化建议", row["suggestion"]) + field("影响范围", row["impact_scope"]) for row in rows)


def full_view(raw, sources):
    stage = raw["attack_chain_speculation"].get("current_stage")
    labels = (("攻击阶段", raw.get("attack_stage")), ("攻击技术", raw.get("technique")), ("技术名称", raw.get("technique_name")))
    details = "".join(field(label, value if isinstance(value, str) and value.strip() else "无") for label, value in labels)
    primary = raw["primary_claim"]
    findings = [[row["type"], row["nature"], row["description"],
                 "\n".join(f'{sources[ref["source"]]} · {ref["field"]}' for ref in row["evidence"])] for row in raw["findings"]]
    facts = [[row["id"], row["fact"], row["source"]] for row in raw["verified_facts"]]
    claims = [[row["claim"], row["result"], row["weight"]] for row in raw["key_claims"]]
    counter = [[row[key] for key in ("claim", "fact", "source", "field", "value")] for row in raw["counter_evidence"]]
    return (heading("核心判断") + field("原始主张", primary["type"]) + field("主张判断", primary["result"])
            + details + heading("攻击与异常行为发现") + table(("类型", "性质", "观察与依据", "证据"), findings)
            + heading("攻击链分析") + (field("当前阶段", stage) if present(stage) else "") + chain_view(raw)
            + heading("已观察事实") + table(("事实 ID", "事实描述", "来源"), facts, ("76px", "", "110px"))
            + heading("研判依据与缺口") + table(("主张", "判断", "权重"), claims)
            + field("反向证据", "见下表" if counter else EMPTY)
            + (table(("受影响主张", "反向事实", "来源", "字段路径", "证据值"), counter) if counter else "")
            + field("不确定性", raw["uncertainty_notes"]) + heading("处置建议") + note("以下为研判建议，尚未执行任何处置。")
            + action_cards(raw["recommended_actions"]) + heading("规则优化建议") + rule_cards(raw["rule_optimization_suggestions"])
            + heading("证据引用明细") + appendix(raw["key_claims"])
            + paragraph("历史研判查询当前尚未接入；五源结构不表示每个来源都有实际证据。")
            + paragraph("置信度表示当前结论的可信程度，不是恶意概率。"))


def fast_view(run, sources):
    raw = run["result"]
    rows = [[sources[row["source"]], row["entity_value"], len(row["evidence_refs"]), row["queried_at"]] for row in raw["matches"]]
    entries = []
    for index, row in enumerate(raw["matches"], start=1):
        entries.append(field("命中序号", index) + field("来源", row["source"]) + field("名单条目 ID", row["entry_id"])
                       + field("命中实体", row["entity_value"]) + field("名单版本", row.get("list_version")) + field("查询时间", row["queried_at"])
                       + table(("引用序号", "证据引用"), list(enumerate(row["evidence_refs"], start=1))))
    return (field("结论", raw["verdict"]) + field("快速研判", "是") + field("事件 ID", run["incident_id"]) + heading("名单命中依据")
            + table(("名单来源", "命中实体", "引用条数", "查询时间"), rows)
            + paragraph("引用条数按每条命中分别统计，不代表独立告警数。该结论由名单规则生成，未进行完整行为研判。")
            + heading("名单及证据明细") + "".join(entries))


def report(run, analyzed_at, sources):
    fast = run["route"] == "fast_classification"
    content = fast_view(run, sources) if fast else hero(run, analyzed_at) + metrics(run) + full_view(run["result"], sources)
    mode = "快速" if fast else "完整"
    return ('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
            '<meta name="viewport" content="width=device-width,initial-scale=1">'
            '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">'
            f'<title>威胁事件研判报告</title><style>{resource("report_style")}</style></head><body><main class="paper {color(run["result"]["verdict"])}">'
            f'<h1>威胁事件{mode}研判报告</h1>{content}{field("事件编号", run["incident_id"])}</main></body></html>')
