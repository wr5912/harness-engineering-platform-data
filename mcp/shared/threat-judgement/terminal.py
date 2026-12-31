"""生成 SOC 回写正文和同一次研判交付的摘要与 HTML。"""

import hashlib
import html
import re

from hep_lfx import business


LIMIT = 1024 * 1024
SOURCE_NAMES = {"alert_whitelist": "告警白名单", "intel_whitelist": "情报白名单", "intel_blacklist": "情报黑名单",
                "graph": "关联图谱", "edr_detail": "终端行为", "asset": "资产", "threat_intel": "威胁情报", "history": "历史事件"}


def markdown_escape(value):
    if isinstance(value, (dict, list, bool)):
        value = business("records").compact(value)
    source = html.escape("—" if value is None else str(value)).replace("&#x27;", "&#39;")
    return re.sub(r"[\\|`*_\[\]]", lambda match: "\\" + match[0], re.sub(r"[\r\n]+", " ", source))


def markdown_table(section):
    title, headers, rows = section

    def line(cells):
        return "| " + " | ".join(markdown_escape(value) for value in cells) + " |"

    table = "\n".join([line(headers), line(["---"] * len(headers)), *(line(row) for row in rows)]) if rows else "无"
    return f"#### {title}\n\n{table}"


def create(run, synopsis, sections, summary, analyzed_at=None, *, fast=False):
    helper = business("records")
    analyzed = analyzed_at or helper.now()
    incident, run_id, route, validation = (run[key] for key in ("incident_id", "run_id", "route", "validation"))
    verdict = run["result"]["verdict"]
    rendered = business("render").report(run, analyzed, SOURCE_NAMES)
    result = {key: value for key, value in run.items() if key not in ("delivery", "fact_evidence", "evidence_gaps")}
    result["schema_version"] = "1.0"
    encoded = rendered.encode()
    if len(encoded) > LIMIT or len(helper.compact(result).encode()) > LIMIT:
        raise ValueError("研判报告或 SOC 结果超过单项 1 MiB 上限")
    mode = "快速" if fast else "完整"
    lead = f"事件 {incident}，{mode}研判结论：{verdict}。"
    detail = (f'命中 {len(run["result"]["matches"])} 条名单记录；依据名单规则生成，未进行完整行为研判。'
              if fast else synopsis if isinstance(synopsis, str) else "")
    suffix = "模型输出校验未通过，需人工复核。" if validation["status"] == "failed" else ""
    snippet = lead + (detail if len(lead + detail + suffix) <= 500 else "完整研判依据与建议见报告。") + suffix
    body = {"runId": run_id, "route": route, "llmInvoked": run["llm_invoked"], "verdict": verdict,
            "validationStatus": validation["status"], "summary": snippet, "reportHtml": rendered, "resultJson": result,
            "schemaVersion": "1.0", "agentName": "threat-analysis"}
    score = run["result"].get("confidence_score")
    if not fast and score is not None:
        body["confidence"] = score
    if run.get("model"):
        body["model"] = run["model"]
    heading = f"### 威胁事件研判摘要\n\n事件编号 {incident} · 结论 {verdict}"
    markdown = "\n\n".join([heading, markdown_escape(synopsis), *(markdown_table(section) for section in sections)])
    report = {"status": "saved", "file_name": f"{incident}-{run_id}.html", "size_bytes": len(encoded),
              "sha256": hashlib.sha256(encoded).hexdigest()}
    delivery = {"markdown": markdown, "analyzed_at": analyzed, "summary": {"unified_event_id": incident, "run_id": run_id,
                 "verdict": verdict, "is_fast": fast, "validation": validation, **summary}, "storage": {"report": report}}
    return {"body": body, "delivery": delivery}


def finish(terminal, storage):
    delivery = terminal["delivery"]
    return {"phase": "done", "result": {**terminal["body"]["resultJson"], "claim_status": "claimed",
            "delivery": {**delivery, "storage": {"summary": storage, **delivery["storage"]}}}, "report_html": terminal["body"]["reportHtml"]}


def fast(snapshot, analyzed_at=None):
    field = business("records").field
    run = snapshot.get("run")
    verdict = field(run, "result", "verdict")
    matches = field(run, "result", "matches")
    if (snapshot.get("route") != "fast" or field(run, "status") != "completed" or field(run, "route") != "fast_classification"
            or field(run, "llm_invoked") is not False or field(run, "validation", "status") != "not_applicable_fast_classification"
            or verdict not in ("误报", "真实告警") or not isinstance(matches, list) or not matches):
        raise ValueError("冻结的名单结论和证据不一致，请核对原取证记录")
    for match in matches:
        if (not isinstance(match, dict) or match.get("source") not in SOURCE_NAMES
                or (match["source"] == "intel_blacklist") != (verdict == "真实告警")
                or not all(isinstance(match.get(key), str) for key in ("entry_id", "entity_value", "queried_at"))
                or not isinstance(match.get("evidence_refs"), list) or not match["evidence_refs"]
                or not all(isinstance(ref, str) for ref in match["evidence_refs"])):
            raise ValueError("冻结的名单结论和证据不一致，请核对原取证记录")
    synopsis = f"命中 {len(matches)} 条名单记录。结论由名单规则生成，未进行完整行为研判。"
    rows = [[SOURCE_NAMES[row["source"]], row["entity_value"], len(row["evidence_refs"]), row["queried_at"]] for row in matches]
    summary = {"matches": [{"source": row["source"], "entity_value": row["entity_value"], "evidence_refs_nums": len(row["evidence_refs"]),
                            "queried_at": row["queried_at"]} for row in matches]}
    return create(run, synopsis, [("名单命中依据", ("名单来源", "命中实体", "引用条数", "查询时间"), rows)], summary, analyzed_at, fast=True)


def full(run, analyzed_at=None):
    raw = run["result"]
    chain = raw["attack_chain_speculation"]
    sections = [
        ("主张与结论", ("研判目标", "主张结论", "置信度", "攻击阶段", "技术"),
         [[raw["primary_claim"]["type"], raw["primary_claim"]["result"], raw["confidence_score"], raw.get("attack_stage"),
           " ".join(filter(None, (raw.get("technique"), raw.get("technique_name"))))]]),
        ("攻击与异常行为发现", ("类型", "性质", "观察与依据", "证据"),
         [[row["type"], row["nature"], row["description"],
           "、".join(f'{SOURCE_NAMES[ref["source"]]} · {ref["field"]}' for ref in row["evidence"])] for row in raw["findings"]]),
        ("已验证事实", ("编号", "事实", "来源"), [[row["id"], row["fact"], SOURCE_NAMES[row["source"]]] for row in raw["verified_facts"]]),
        ("已观察路径", ("事实编号", "描述"), [["、".join(row["fact_refs"]), row["description"]] for row in chain["observed_path"]]),
        ("可能后续行为", ("技术", "名称", "推测"), [[row[key] for key in ("technique", "technique_name", "description")] for row in chain["possible_next_steps"]]),
        ("支持证据", ("主张", "来源", "字段"), [[claim["claim"], SOURCE_NAMES[ref["source"]], ref["field"]]
                                           for claim in raw["key_claims"] for ref in claim["evidence"]]),
        ("反证与取证限制", ("主题", "说明"), [[row["claim"], row["fact"]] for row in raw["counter_evidence"]]
                                          + ([["不确定性", raw["uncertainty_notes"]]] if raw["uncertainty_notes"] else [])),
        ("推荐处置", ("优先级", "动作", "已观察目标", "理由"), [[row[key] for key in ("priority", "action", "target", "reason")] for row in raw["recommended_actions"]]),
        ("规则优化建议", ("层级", "建议", "影响范围"), [[row[key] for key in ("rule_level", "suggestion", "impact_scope")]
                                                for row in raw["rule_optimization_suggestions"]]),
    ]
    keys = ("reasoning_summary", "verified_facts", "primary_claim", "confidence_score", "attack_stage", "technique", "technique_name",
            "uncertainty_notes", "rule_optimization_suggestions", "recommended_actions", "counter_evidence", "attack_chain_speculation")
    summary = {**{key: raw[key] for key in keys if key in raw}, "key_claims": [{"claim": row["claim"], "result": row["result"]} for row in raw["key_claims"]]}
    summary["findings"] = [{key: row[key] for key in ("type", "nature", "description")} for row in raw["findings"]]
    return create(run, raw["reasoning_summary"], sections, summary, analyzed_at)
