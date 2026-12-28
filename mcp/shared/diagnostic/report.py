"""按冻结的业务模板交付诊断报告、聊天视图和完整证据。"""

import base64
import hashlib
import json
import re

from hep_lfx import business, resource

TITLES = {"device-offline": "设备不在线排查", "business-access": "业务访问故障排查"}
LABELS = {"CONFIRMED": "已确认", "SUPPORTED": "候选有支持", "CONFLICT": "证据冲突", "UNKNOWN": "根因尚未确认"}
ESCAPES = str.maketrans({"<": r"\u003c", ">": r"\u003e", "&": r"\u0026", "\u2028": r"\u2028", "\u2029": r"\u2029"})


def distinct(items):
    return list(dict.fromkeys(items))


def recommendation(index, title, owner, verification, facts):
    return {"recommendationId": f"R{index}", "title": title, "owner": owner, "state": "pending", "stateLabel": "待核对",
            "verification": verification, "evidenceRefs": distinct(fact["id"] for fact in facts)}


def recommendations(kind, scope, items, blocker):
    same = [item for item in items if item.get("request_attempts")]
    if blocker:
        ids = set(blocker.get("evidence_ids", []))
        yield ("核对原服务的授权和返回记录", "SOC 平台维护责任方", "只核对原来源、连接和权限，无需切换凭据或重复请求。",
               [item for item in items if item["id"] in ids])
    if kind == "device-offline":
        target = (scope.get("asset") or scope["requested"].get("asset") or {}).get("ip", "原资产")
        yield (f"核对 {target} 的实际管理侧状态", "对象归属责任团队", "提供该设备已有管理、网卡或电源的观测及发生时间。",
               [item for item in items if item["check"] in {"resolve", "soc-state", "management-observation"}])
    else:
        targets = scope["requested"]
        service = f'{targets["target"]["ip"]}:{targets["port"]}/{targets["protocol"].upper()}'
        yield (f"核对原客户端访问 {service} 的失败记录", "原客户端与目标主机维护人员",
               "提供原客户端准确时间、源端口和错误，以及同一目标当时的应用或监听记录。", same)


def partial_failures(items):
    result = {"failed": [], "unavailable": [], "notExecuted": [], "noData": [], "unknownEvidence": [], "inconclusive": []}
    for item in items:
        check, status = item["check"], item["status"]
        error = {"check": check, "status": status, "actionStatus": item["execution_status"], "reason": item.get("error", item.get("message"))}
        if item["execution_status"] == "failed" or status == "failed":
            result["failed"].append(error)
        elif status == "unavailable":
            result["unavailable"].append(error)
        elif item["execution_status"] == "not_executed":
            result["notExecuted"].append(check)
        elif status == "no_data" or item.get("status_detail") in {"NO_RECORD", "NO_DATA", "NO_MATCH"}:
            result["noData"].append(check)
        elif status in {"unknown", "partial"}:
            result["unknownEvidence"].append(check)
            result["inconclusive"].append(error)
    result["successNoMatch"] = result["noData"][:]
    return result


def conclusion(kind, context, items, causes, gaps):
    conflicting = any(item["status"] == "conflict" for item in causes)
    root = next((item for state in ("confirmed", "supported") for item in causes if item["status"] == state), {})
    state = "CONFLICT" if conflicting else root.get("status", "unknown").upper()
    scope = context.shared["scope"]
    requested = scope["requested"]
    addresses = {side: (scope.get(side) or requested.get(side) or {}).get("ip") for side in ("asset", "observer", "source", "target")}
    addresses.update({key: requested.get(key) for key in ("protocol", "port") if key in requested})
    local_items = [item for item in items if item["run_id"] == context.run_id]
    actions = [recommendation(index, *fields) for index, fields in enumerate(recommendations(kind, scope, local_items, context.shared.get("authentication_blocker")), 1)]
    return {"conclusionVersion": "1.0", "kind": kind, "runId": context.run_id, "currentStatus": LABELS[state], "currentStatusCode": state,
            "impactLevel": "UNKNOWN", "incidentSummary": TITLES[kind], "impactScope": {"objects": addresses},
            "rootCause": {"status": LABELS[state], "statusCode": state, "title": root.get("title", LABELS[state]) if not conflicting else LABELS[state],
                          "supportingFacts": root.get("support_evidence_ids", []), "contradictingFacts": root.get("refutation_evidence_ids", []),
                          "gaps": gaps[:12], "note": "以同对象、带来源和时间的事实为依据。"},
            "primaryRecommendation": actions[0], "followupRecommendations": actions[1:], "stopStatus": context.loop.get("stop_reason"),
            "stopStatusCode": "STOPPED" if context.loop.get("stop_reason") else "EVIDENCE_COMPLETE",
            "recommendationLifecycle": [{key: item[key] for key in ("recommendationId", "state", "stateLabel")} for item in actions],
            "verificationMethod": "核对同一对象的现有只读记录和发生时间。", "activeProbes": "NOT_EXECUTED(未执行主动检查)",
            "evidenceRefs": [{"check": item["check"], "factId": item["id"], "nodeId": item["node_id"], "runId": item["run_id"],
                              "observedAt": item.get("observed_at"), "actionStatus": item["execution_status"], "rawReceiptRefs": item["raw_receipt_refs"]}
                             for item in items], "partialFailures": partial_failures(items)}


def result(kind, context, terminal):
    items = list(context.shared["facts"].values())
    causes = context.shared["causes"]
    gaps = [gap for fact in items for gap in fact["gaps"]]
    unified = conclusion(kind, context, items, causes, gaps)
    confirmed = unified["currentStatusCode"] == "CONFIRMED"
    return {"kind": kind, "status": "complete" if confirmed else "incomplete", "conclusion": "confirmed" if confirmed else "inconclusive",
            "run_id": context.run_id, "diagnostic_id": context.shared.get("diagnostic_id", context.run_id), "terminal": terminal,
            "input": context.shared["input"], "scope": context.shared["scope"], "unified_conclusion": unified,
            "item_count": len(items), "items": items, "causes": causes, "rounds": context.shared["rounds"],
            "raw_receipts": list(context.shared["receipts"].values()), "gaps": gaps, "execution_status": "unverified",
            "message": "已保存只读事实、候选和缺口。", "next_check": unified["primaryRecommendation"]["title"],
            "active_checks_executed": False, "active_probes_executed": False}


def view_projection(value, allowed):
    if isinstance(value, dict):
        return {key: view_projection(item, allowed) for key, item in value.items() if key in allowed}
    if isinstance(value, list):
        return [view_projection(item, allowed) for item in value]
    return value


def receipt_body(receipt):
    raw = receipt.get("raw", receipt.get("receipt"))
    if isinstance(raw, dict):
        content = raw.get("structuredContent")
        blocks = raw.get("contents", raw.get("content"))
        if content is not None:
            raw = content
        elif isinstance(blocks, list) and len(blocks) == 1 and isinstance(blocks[0].get("text"), str):
            raw = blocks[0]["text"]
            try:
                raw = json.loads(raw)
            except ValueError:
                pass
    if receipt.get("error"):
        return {"source": receipt.get("serverId"), "operation": receipt.get("operation"), "error": receipt["error"],
                "http_status": receipt.get("http_status"), "error_code": receipt.get("error_code"), "response": raw}
    return raw


def presentation(value, allowed):
    facts = [item for item in value.get("items", []) if item["run_id"] == value["run_id"]]
    wanted = {ref["receipt_id"] for item in facts for ref in item["raw_receipt_refs"] if ref["run_id"] == value["run_id"]}
    keep = {"kind", "run_id", "scope", "input", "causes", "unified_conclusion", "business_path"}
    report = view_projection({**{key: value[key] for key in keep if key in value}, "items": facts}, allowed)
    # 两类组合只交付 SOC 事实。现场探测由业务实例按原请求核实后写入，不能继承上游同名字段。
    report["field_checks"] = []
    receipts = [{"id": receipt["id"], "content": receipt_body(receipt), "truncated": False}
                for receipt in value.get("raw_receipts", []) if receipt["id"] in wanted]
    return {"report": report, "receipts": receipts}


def render(model, template, title, tags):
    result = template.replace("<head>", "<head>" + tags, 1).replace("{{TITLE}}", title, 1).replace("{{EVIDENCE_DATA}}", "[]", 1)
    marker = r"(<script\b(?=[^>]*\btype=[\"']application/json[\"'])[^>]*>\s*)__FAULT_PRESENTATION_DATA__(\s*</script>)"
    text = json.dumps(model, ensure_ascii=False, separators=(",", ":")).translate(ESCAPES)
    html, matches = re.subn(marker, lambda match: match[1] + text + match[2], result, flags=re.I)
    if matches != 1:
        raise ValueError("固定业务模板数据入口无效")
    return html


def render_chat(model, template, title, metadata):
    for limit in (None, 16_000, 8000, 4000, 2000, 900, 0):
        if limit is None:
            receipts = model["receipts"]
        else:
            receipts = []
            for item in model["receipts"]:
                text = json.dumps(item["content"], ensure_ascii=False, indent=2)
                receipts.append(item if len(text) <= limit else {"id": item["id"], "text": text[:limit], "truncated": True})
        html = render({**model, "receipts": receipts}, template, title, metadata)
        if len(html.encode()) <= 256 * 1024:
            return html
    raise ValueError("排故聊天正文超过 256 KiB，已保留可读结论的一致性")


def template_metadata(template, source):
    renderer = re.search(r"<script data-fault-renderer>([\s\S]*?)</script>", template)
    runtime = re.search(r"<script data-fault-runtime>([\s\S]*?)</script>", template)
    if not renderer or not runtime or not re.fullmatch(r"[a-f0-9]{40}", source["commit"]):
        raise ValueError("固定排故模板缺少可核来源与渲染脚本")
    if hashlib.sha256(template.encode()).hexdigest() != source["sha256"] or hashlib.sha256(renderer[1].encode()).hexdigest() != source["rendererSha256"]:
        raise ValueError("排故模板与冻结摘要不一致")
    tags = f'<meta name="fault-template-source" content="{source["commit"]}">'
    tags += f'<meta name="fault-template-renderer-sha256" content="{source["rendererSha256"]}">'
    tags += f'<meta name="report-template-source" content="business:security-operations-expert@{source["commit"]}">'
    tags += f'<meta name="report-template-sha256" content="{source["sha256"]}">'
    scripts = " ".join("'sha256-" + base64.b64encode(hashlib.sha256(chunk[1].encode()).digest()).decode() + "'" for chunk in (renderer, runtime))
    csp = f'<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src {scripts}; style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'
    return tags, csp


def artifacts(value, _config, _context):
    template = resource("fault_report_template")
    source = json.loads(resource("fault_report_source"))
    allowed = set(json.loads(resource("fault_report_fields")))
    evidence = business("evidence")
    result = evidence.redact({**value, "report_template": source, "generated_at": value.get("generated_at", evidence.now())})
    model = presentation(result, allowed)
    kind, title = result["kind"], TITLES[result["kind"]]
    tags, csp = template_metadata(template, source)
    return [{"id": "report", "filename": f"{kind}-report.html", "contentType": "text/html; charset=utf-8", "body": render(model, template, title, tags + csp)},
            {"id": "details", "filename": f"{kind}-details.json", "contentType": "application/json", "body": json.dumps(result, ensure_ascii=False, indent=2)},
            {"id": "chat", "filename": f"{kind}-report-chat.html", "contentType": "text/html; charset=utf-8", "body": render_chat(model, template, title, tags)}]
