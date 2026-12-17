"""认领原会话事件并冻结已有 SOC 证据。"""

import hashlib
import json
import time

from hep_lfx import business, current_run, stage_artifact


ALERT = "get_detect_alert_by_alert_id"
WHITELIST = "list_detect_whitelist"
INTEL = "get_correlate_threat_intel"
INCIDENT_DETAIL = "get_correlate_incident_by_incident_id"
ALERT_TOOL = f"ai_soc_detect__{ALERT}"
WHITELIST_TOOL = f"ai_soc_detect__{WHITELIST}"


def read_key(payload):
    return business("records").compact([payload["resource"], payload["tool"], payload["args"]])


def plan(state, requests):
    state["batch"] = {read_key(payload): {"payload": payload} for payload in requests}
    return list(state["batch"])


async def read(state, payload, node):
    started = time.monotonic()
    reply = await business("soc").dependency(payload, state["incident"], node)
    timed = {**reply, "_host_latency_ms": round((time.monotonic() - started) * 1000)}
    state["cached"][read_key(payload)] = timed
    return timed


def evidence_snapshot(state, fast=None):
    incident = state["incident"]
    cached = state["cached"]
    run = {"incident_id": incident["incident_id"], "run_id": incident["run_id"], "judgement_id": incident["judgement_id"],
           "schema_version": "1.0", "model": None, "llm_invoked": False, "report_revision": 1,
           "mcp_calls": len(cached), "mcp_failures": sum(reply["status"] == "error" for reply in cached.values())}
    if fast is not None:
        run.update(status="completed", route="fast_classification", result=fast,
                   validation={"status": "not_applicable_fast_classification"})
    else:
        run.update(status="evidence_failed", error_type=state.get("evidence_error", "FrozenEvidenceUnavailable"))
    return {"route": "fast" if fast is not None else "failure", "files": {}, "targets": [], "run": run}


async def pending_candidates(state, node):
    soc = business("soc")
    records = business("records")
    refs = business("references")
    reply = await read(state, soc.request("correlate", soc.PENDING, soc.PENDING_PAGE), node)
    data = records.response_data(reply)
    rows = data if isinstance(data, list) else records.first(*(records.field(data, key) for key in ("records", "items", "list", "content", "rows")))
    if (records.number(records.field(reply, "result", "code")) != 200 or not isinstance(rows, list)
            or (not rows and (records.number(records.field(data, "total")) or 0) > 0)
            or any(not isinstance(records.field(row, "incidentId"), str) or not refs.INCIDENT.fullmatch(row["incidentId"]) for row in rows)):
        reason = (soc.failure_reason(reply.get("error_type"), reply.get("status_code")) if reply["status"] == "error"
                  else "SOC 回执缺少可核实的事件清单")
        state["selection"] = {"status": "select_failed", "reason": f"SOC 待研判列表查询失败：{reason}。本轮未认领事件。"}
        return None
    return records.unique(row["incidentId"] for row in rows if row.get("judgeStatus") in (None, "NONE", "NEW"))[:soc.PENDING_PAGE["pageSize"]]


def known_claim(reply, incident):
    records = business("records")
    body = records.field(reply, "result", "data") if reply["status"] == "success" else None
    identity = records.field(body, "judgementId")
    if (isinstance(identity, str) and identity.strip() and len(identity) <= 160
            and not any(ord(char) < 32 or char in "/\\" for char in identity)
            and ("incidentId" not in body or body["incidentId"] == incident)):
        return identity
    return None


async def claim(value, node):
    run = current_run.get()
    if run.get("session_scoped") is not True:
        raise ValueError("准备研判证据需要实例原生会话")
    refs = business("references")
    records = business("records")
    soc = business("soc")
    ordered = value.get("next_pending") is True
    incident = {"incident_id": value.get("incident_id", ""), "run_id": run["run_id"], "phase": "select" if ordered else "claim", "writes": set()}
    state = refs.case_store(incident)
    candidates = await pending_candidates(state, node) if ordered else [incident["incident_id"]]
    if candidates is None:
        return await refs.receipt(node, "finish")
    incident["phase"] = "claim"
    for identity in candidates:
        incident["incident_id"] = identity
        incident["writes"].discard("claim")
        try:
            reply = await soc.dependency(soc.request("correlate", soc.CLAIM, {"incidentId": identity}), incident, node)
            judgement = known_claim(reply, identity)
            if judgement:
                incident.update(judgement_id=judgement, claim_status="claimed")
                return await refs.receipt(node, "basic", incident)
            if reply["status"] == "error":
                code = records.field(reply, "result", "code")
                if code:
                    state["refusal"] = {"code": code, "message": records.field(reply, "result", "msg")}
                    incident["claim_status"] = "rejected"
                else:
                    state["claim_error"] = soc.failure_reason(reply.get("error_type"), reply.get("status_code"))
                if ordered and code == 409:
                    state.pop("refusal", None)
                    incident.pop("claim_status", None)
                    continue
        except (ValueError, RuntimeError):
            pass
        incident["phase"] = "finish"
        return await refs.receipt(node, "finish", incident)
    reason = "当前页的待研判事件均存在明确认领冲突，本轮未取得认领。" if candidates else "当前页没有待研判事件。"
    state["selection"] = {"status": "empty", "reason": reason}
    incident["phase"] = "finish"
    return await refs.receipt(node, "finish")


async def fail_evidence(state, node, reason):
    state["evidence_error"] = reason
    state["incident"]["phase"] = "evidence_failed"
    return {**await business("references").receipt(node, "freeze", state["incident"]), "items": []}


def intel_request(page):
    return business("soc").request("correlate", INTEL, {"pageNum": page, "pageSize": business("fast").INTEL_PAGE_SIZE})


async def plan_alerts(_value, node):
    refs = business("references")
    soc = business("soc")
    state = refs.case_store()
    incident = state["incident"]
    incident["phase"] = "basic"
    reason = "IncidentReadUnconfirmed"
    try:
        reply = await read(state, soc.request("correlate", INCIDENT_DETAIL, {"incidentId": incident["incident_id"]}), node)
        data = business("records").response_data(reply)
        if isinstance(data, dict) and ("incidentId" not in data or data["incidentId"] == incident["incident_id"]):
            identities = business("fast").alert_ids(data)
            if identities:
                state.update(incident_data=data, alert_count=len(identities))
                requests = [soc.request("detect", ALERT, {"alertId": identity}) for identity in identities]
                requests.extend([soc.request("detect", WHITELIST, {}), intel_request(1)])
                return {**await refs.receipt(node, "basic", incident), "items": plan(state, requests)}
            reason = "NoContributingAlerts"
    except (ValueError, RuntimeError):
        pass
    return await fail_evidence(state, node, reason)


async def read_batch(value, node):
    state = business("references").case_store()
    records = business("records")
    item = state.get("batch", {}).get(value["item"])
    if state["incident"]["phase"] not in ("basic", "enrich") or not item or "reply" in item:
        raise ValueError("读取不属于本案批次")
    item["reply"] = None
    payload = item["payload"]
    if payload["tool"] == records.EVENT_TOOL:
        budget = min(30, max(10, 1200 // len(state["collection"]["behavior"])))
        reply = await records.read_event_pages(payload, lambda query: read(state, query, node), budget)
    else:
        reply = await read(state, payload, node)
    state["cached"][read_key(payload)] = reply
    item["reply"] = reply
    return {"status": reply["status"]}


def resolved_alerts(entries):
    records = business("records")
    for entry in entries:
        if entry["payload"]["tool"] == ALERT_TOOL:
            alert = records.response_data(entry.get("reply"))
            if isinstance(alert, dict):
                expected = entry["payload"]["args"]["alertId"]
                returned = records.first(alert.get("alert_id"), alert.get("alertId"), alert.get("id"))
                if returned is None or str(returned) == expected:
                    yield {**alert, "alert_id": expected}


async def basic(_value, node):
    refs = business("references")
    records = business("records")
    fast = business("fast")
    state = refs.case_store()
    incident = state["incident"]
    if incident["phase"] != "basic":
        return await refs.receipt(node, "freeze", incident)
    try:
        entries = list(state["batch"].values())
        alerts = list(resolved_alerts(entries))
        if not alerts:
            return await fail_evidence(state, node, "NoResolvedAlerts")
        white = next((records.response_data(entry.get("reply")) for entry in entries if entry["payload"]["tool"] == WHITELIST_TOOL), None)
        queried = records.now()

        async def read_intel(page):
            payload = intel_request(page)
            cached = state["cached"].get(read_key(payload))
            return records.response_data(cached if cached is not None else None if page == 1 else await read(state, payload, node))

        intel = await fast.complete_intel(read_intel)
        outcome = fast.classify(state["incident_data"], alerts, white, intel, queried) if isinstance(white, list) and intel is not None else None
        if outcome is not None:
            state["snapshot"] = evidence_snapshot(state, outcome)
            incident["phase"] = "write"
            return await refs.receipt(node, "freeze", incident)
        state["collection"], requests = records.begin(state["incident_data"], alerts)
        incident["phase"] = "enrich"
        return {**await refs.receipt(node, "enrich", incident), "items": plan(state, requests)}
    except (ValueError, TypeError, OverflowError, RuntimeError) as error:
        reason = str(error) if str(error) in ("InvalidEvidenceTime", "MissingThreatType", "TooManyAnchorEntities") else "BasicEvidenceUnavailable"
        return await fail_evidence(state, node, reason)


def cached(state):
    return lambda payload: state["cached"].get(read_key(payload))


async def enrich(_value, node):
    refs = business("references")
    state = refs.case_store()
    if "collection" not in state:
        return {**await refs.receipt(node, "freeze", state["incident"]), "items": []}
    items = plan(state, business("records").plan_behavior(state["collection"], cached(state)))
    return {**await refs.receipt(node, "behavior", state["incident"]), "items": items}


async def plan_corroboration(_value, node):
    refs = business("references")
    state = refs.case_store()
    if "collection" not in state:
        return {**await refs.receipt(node, "freeze", state["incident"]), "items": []}
    state["corroboration"] = business("records").plan_corroboration(state["collection"], cached(state))
    return {**await refs.receipt(node, "corroboration", state["incident"]), "items": plan(state, state["corroboration"])}


async def assemble(_value, node):
    refs = business("references")
    records = business("records")
    state = refs.case_store()
    incident = state["incident"]
    if "collection" not in state:
        return await refs.receipt(node, "freeze", incident)
    try:
        evidence, audit = records.assemble(state["collection"], cached(state), incident["incident_id"], state["alert_count"], state["corroboration"])
        body = records.compact(evidence)
        encoded = body.encode()
        if len(encoded) > 512 * 1024:
            return await fail_evidence(state, node, "FrozenEvidenceTooLarge")
        run = evidence_snapshot(state)["run"]
        del run["error_type"]
        ledger = [records.sparse({"scope": json.loads(key), "status": reply["status"], "latency_ms": reply.get("_host_latency_ms"),
                                  "error_type": reply.get("error_type")}) for key, reply in state["cached"].items()]
        state["snapshot"] = {"route": "full", "threshold": 0.75, "targets": business("validation").target_references(evidence),
                             "files": {"five-source-output.json": body, "five-source-audit.json": records.compact(audit),
                                       "call-ledger.audit.json": records.compact(ledger)},
                             "run": {**run, "status": "awaiting_judgement", "route": "five_source", "input_sha256": hashlib.sha256(encoded).hexdigest()}}
        incident["phase"] = "write"
        return await refs.receipt(node, "freeze", incident)
    except (ValueError, RuntimeError, TypeError, OverflowError):
        return await fail_evidence(state, node, "FrozenEvidenceUnavailable")


def identity(incident):
    return {"run_id": incident["run_id"], "incident_id": incident["incident_id"], "claim_status": incident.get("claim_status", "unknown")}


async def finish_unclaimed(_value, node):
    refs = business("references")
    state = refs.case_store()
    incident = state["incident"]
    if "selection" in state:
        selection = state["selection"]
        return {"run_id": incident["run_id"], "status": selection["status"], "claim_status": "unclaimed",
                "delivery": {"status": "not_generated", "markdown": selection["reason"]}}
    refusal = state.get("refusal")
    status = "rejected" if refusal else "unknown"
    await refs.receipt(node, status, incident)
    if refusal:
        message = refusal.get("message") or ""
        if "不可领取" in message:
            reason = "该威胁事件的已有研判仍在锁定期，请查看历史研判。" + message.replace("不可领取", "", 1).replace("T", " ", 1)
        else:
            reason = business("soc").failure_reason("SocRejected", refusal["code"]) + "。本次认领被拒，未开始取证。"
        markdown = f'### 研判未完成\n\n{reason}\n\n事件编号：{incident["incident_id"]}\n'
    else:
        claim_error = f'：{state["claim_error"]}。' if state.get("claim_error") else "未返回可核验回执。"
        markdown = f'SOC 事件认领{claim_error}认领结果未知，本轮未继续取证或回写。请在 SOC 按事件编号 {incident["incident_id"]} 核验。\n'
    return {**identity(incident), "status": status, **({"error_code": refusal["code"]} if refusal else {}),
            "delivery": {"status": "not_generated", "markdown": markdown}}


async def freeze(_value, node):
    refs = business("references")
    records = business("records")
    state = refs.case_store()
    incident = state["incident"]
    snapshot = state.get("snapshot") or evidence_snapshot(state)
    evidence = business("validation").verify_frozen(snapshot) if snapshot["route"] == "full" else None
    failures = list(incident.get("read_failures", {}).values())
    result = {**identity(incident), "status": snapshot["route"], "judgement_id": incident["judgement_id"]}
    if failures:
        result["soc_read_failures"] = failures
    if evidence is not None:
        result.update(evidence=evidence, evidence_references=refs.references(evidence["enriched_context"]), target_references=snapshot["targets"],
                      evidence_sha256=snapshot["run"]["input_sha256"], low_confidence_threshold=snapshot["threshold"])
        result = refs.limit(result)
        snapshot["references"] = [{key: ref[key] for key in ("ref", "source", "field")} for ref in result["evidence_references"]]
        snapshot["targets"] = result["target_references"]
    if snapshot["route"] == "fast":
        result["verdict"] = snapshot["run"]["result"]["verdict"]
    if snapshot["route"] == "failure":
        result["error_code"] = snapshot["run"].get("error_type", "EvidenceUnavailable")
    body = records.compact({**snapshot, "read_failures": failures, "contract": 1, "algorithm": refs.ALGORITHM,
                            "fingerprints": current_run.get()["shared"]["fingerprints"]})
    artifact = refs.artifact(refs.SNAPSHOT_ID, "threat-evidence.json", "application/json", body, internal=True)
    await stage_artifact(artifact)
    await refs.receipt(node, snapshot["route"], incident)
    return result
