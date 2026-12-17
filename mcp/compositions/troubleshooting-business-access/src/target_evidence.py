"""核对原故障窗内既有的目标入站观察及采集归属。"""

import json
import re

from hep_lfx import business

CHANNEL = "Microsoft-Windows-Sysmon/Operational"
LIMIT = 8


def object_of(value):
    return value if isinstance(value, dict) else {}


def identifier(value):
    return isinstance(value, str) and bool(re.fullmatch(r"[A-Za-z0-9_.-]{1,128}", value))


def mac(value):
    return value.lower() if isinstance(value, str) and re.fullmatch(r"(?:[0-9a-f]{2}:){5}[0-9a-f]{2}", value, re.I) else None


def milliseconds(value):
    time = business("evidence").time_of(value)
    return round(time.timestamp() * 1000) if time is not None else None


def source_eligible(source, requested):
    if source.get("status") == "not_found":
        return "assetId" not in requested and not source.get("secondary_address_conflicts")
    if source.get("status") != "resolved":
        return False
    candidates, selected = source.get("candidates", []), source.get("selected", {})
    if len(candidates) == 1:
        return selected.get("ip") == requested["ip"]
    if requested.get("assetId") != selected.get("assetId") or str(selected.get("assetType", "")).lower() not in ("host", "server"):
        return False
    edges = source.get("ownership", [])
    return all(item["assetId"] == selected["assetId"] or item.get("hostAssetId") == selected["assetId"] and
               sum(edge.get("componentAssetId") == item["assetId"] and edge.get("hostAssetId") == selected["assetId"] for edge in edges) == 1
               for item in candidates)


def plan(context):
    current = context.shared
    inputs, scope = current["input"], current["scope"]
    target = current["assets"].get("target")
    if not target or str(target.get("assetType", "")).lower() not in ("host", "server") or inputs["protocol"] != "tcp":
        return None
    if context.config["connections"].get("event") != "ai-soc-event" or context.config["connections"].get("master") != "ai-soc-master":
        return None
    if inputs["source"]["ip"] == inputs["target"]["ip"]:
        return None
    facts = list(current["facts"].values())
    relevant = [item for item in facts if item["check"] in {"configuration-path", "pathEvidence", "portEvidence"}]
    if not any(item["check"] == "configuration-path" and not item.get("business_path", {}).get("complete")
               or item["check"] == "portEvidence" and item.get("status_detail") == "NO_RECORD" for item in relevant):
        return None
    identities = next((item["endpoint_identities"] for item in reversed(facts) if item["check"] == "unique-endpoints"), {})
    left, right = identities.get("source", {}), identities.get("target", {})
    if right.get("status") != "resolved" or right.get("selected", {}).get("assetId") != target["assetId"] or len(right.get("candidates", [])) != 1:
        return None
    if right.get("secondary_address_conflicts") or not source_eligible(left, inputs["source"]):
        return None
    addresses = [row for row in business("evidence").object_rows(target.get("ips")) if row.get("ip") == inputs["target"]["ip"]]
    target_mac = mac(addresses[0].get("mac")) if len(addresses) == 1 and addresses[0].get("ipType") == "business" else None
    explicit = scope["time"].get("query_window")
    window = explicit or scope["time"].get("initial_log_window")
    if not target_mac or not window:
        return None
    candidate = not explicit or left.get("status") == "not_found" or left.get("secondary_address_conflicts") or target.get("wazuhIpConflicts") \
        or object_of(target.get("addressIdentity")).get("state", "CONSISTENT") != "CONSISTENT" \
        or any(fact.get("translated") or fact.get("translation_unresolved") for fact in relevant)
    return {"target": target, "target_mac": target_mac, "input": inputs, "window": window, "candidate": bool(candidate),
            "start": milliseconds(window["from"]), "end": milliseconds(window["to"])}


def search_arguments(selected):
    inputs = selected["input"]
    target, source = inputs["target"]["ip"], inputs["source"]["ip"]
    filters = {"ocsf.device.ip": [target], "ocsf.src_endpoint.ip": [source], "ocsf.dst_endpoint.ip": [target],
               "ocsf.dst_endpoint.port": [str(inputs["port"])], "ocsf.connection_info.protocol_name": ["tcp"]}
    if "sourcePort" in inputs:
        filters["ocsf.src_endpoint.port"] = [str(inputs["sourcePort"])]
    return {"body": {"from": selected["start"], "to": selected["end"], "classUid": 4001, "filters": filters, "size": LIMIT}}


def raw_record(ocsf):
    text = ocsf.get("raw_data")
    if not isinstance(text, str) or len(text) > 128_000:
        return {}
    try:
        return object_of(json.loads(text))
    except ValueError:
        return {}


def receipt_projection(reply):
    data = object_of(business("evidence").payload(reply))
    observations = data.get("observations")
    rows = []
    for entry in business("evidence").object_rows(observations)[:LIMIT]:
        source = object_of(entry.get("source"))
        ocsf = object_of(source.get("ocsf"))
        raw = raw_record(ocsf)
        win = object_of(object_of(raw.get("data")).get("win"))
        attributes = object_of(win.get("eventdata"))
        rows.append({"id": entry.get("id"), "index": entry.get("index"), "source_asset_id": source.get("source_asset_id"),
                     "time": source.get("time"), "source_key": source.get("source_key"),
                     "ocsf": {key: ocsf.get(key) for key in ("class_uid", "activity_id", "time", "device", "src_endpoint", "dst_endpoint", "connection_info", "metadata", "actor")},
                     "original": {key: attributes.get(key) for key in ("utcTime", "sourceIp", "sourcePort", "destinationIp", "destinationPort", "protocol", "initiated", "processId", "processGuid")}})
    return {"data": {"complete": data.get("complete"), "cursor_present": bool(data.get("cursor")),
                     "returned": len(observations) if isinstance(observations, list) else None, "observations": rows}}


def inspect_event(entry, selected):
    evidence = business("evidence")
    inputs = selected["input"]
    source = object_of(entry.get("source"))
    ocsf = object_of(source.get("ocsf"))
    meta = object_of(ocsf.get("metadata"))
    if not all(identifier(entry.get(key)) for key in ("index", "id")) or source.get("source_key") != "wazuh_log" \
        or ocsf.get("class_uid") != 4001 or ocsf.get("activity_id") != 1 or object_of(meta.get("product")).get("name") != "Sysmon" \
        or meta.get("event_code") != "3" or meta.get("log_name") != CHANNEL:
        return None, "EVENT_TYPE"
    device, left, right, connection = (object_of(ocsf.get(key)) for key in ("device", "src_endpoint", "dst_endpoint", "connection_info"))
    source_port = left.get("port")
    if (device.get("ip"), left.get("ip"), right.get("ip"), right.get("port"), connection.get("protocol_name")) \
        != (inputs["target"]["ip"], inputs["source"]["ip"], inputs["target"]["ip"], inputs["port"], "tcp") \
        or not evidence.positive_id(source_port) or source_port > 65535 or source_port != inputs.get("sourcePort", source_port):
        return None, "TUPLE"
    raw = raw_record(ocsf)
    win = object_of(object_of(raw.get("data")).get("win"))
    event, system = (object_of(win.get(key)) for key in ("eventdata", "system"))
    if connection.get("direction_id") != 1 or not (event.get("initiated") is False or event.get("initiated") == "false"):
        return None, "DIRECTION"
    if (system.get("eventID"), system.get("channel"), system.get("providerName")) != ("3", CHANNEL, "Microsoft-Windows-Sysmon") \
        or (event.get("sourceIp"), event.get("destinationIp"), event.get("destinationPort"), event.get("sourcePort"), event.get("protocol")) \
        != (inputs["source"]["ip"], inputs["target"]["ip"], str(inputs["port"]), str(source_port), "tcp"):
        return None, "ORIGINAL_EVENT"
    return checked_observation(entry, selected, source, ocsf, device, event, system, raw, meta, source_port)


def checked_observation(entry, selected, source, ocsf, device, event, system, raw, meta, source_port):
    evidence = business("evidence")
    value = event.get("utcTime")
    event_time = value.replace(" ", "T") + "Z" if isinstance(value, str) and re.fullmatch(r"\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}", value) else ""
    times = [milliseconds(event_time), milliseconds(meta.get("original_time"))]
    if any(time is None or not selected["start"] <= time <= selected["end"] for time in times) \
        or times[1] != milliseconds(system.get("systemTime")) or ocsf.get("time") != times[1] or source.get("time") != times[1]:
        return None, "TIME"
    agent_id = object_of(object_of(ocsf.get("unmapped")).get("wazuh")).get("agent_id")
    source_id, hostname = source.get("source_asset_id"), device.get("hostname")
    agent = object_of(raw.get("agent"))
    if not evidence.positive_id(source_id) or not identifier(agent_id) or not isinstance(hostname, str) or not re.fullmatch(r"[\w.-]{1,253}", hostname) \
        or (agent.get("id"), agent.get("ip"), agent.get("name")) != (agent_id, selected["target"]["ip"], hostname):
        return None, "SOURCE"
    process = object_of(object_of(ocsf.get("actor")).get("process"))
    name, pid, uid, image = process.get("name"), process.get("pid"), process.get("uid"), event.get("image")
    if not isinstance(name, str) or not re.fullmatch(r"[\w ._()-]{1,96}", name) or not evidence.positive_id(pid) \
        or not isinstance(uid, str) or not re.fullmatch(r"\{[a-f0-9-]{36}\}", uid, re.I) or str(pid) != event.get("processId") \
        or uid != event.get("processGuid") or not isinstance(image, str) or re.split(r"[/\\]+", image)[-1].lower() != name.lower():
        return None, "PROCESS"
    inputs = selected["input"]
    return {"index": entry["index"], "id": entry["id"], "observedAt": event_time, "socEventTime": meta["original_time"],
            "sourceIp": inputs["source"]["ip"], "targetIp": inputs["target"]["ip"], "sourcePort": source_port, "port": inputs["port"],
            "protocol": "tcp", "direction": "INBOUND", "process": {"name": name, "pid": pid, "uid": uid},
            "observer": {"hostname": hostname, "sourceAssetId": source_id, "agentId": agent_id},
            "reportedSourcePortMatched": inputs.get("sourcePort") == source_port}, None


def checked_page(page, selection):
    evidence = business("evidence")
    if not isinstance(page, dict) or not isinstance(page.get("observations"), list) or len(page["observations"]) > LIMIT \
        or type(page.get("complete")) is not bool or "cursor" not in page or page["complete"] and page["cursor"] is not None:
        raise evidence.ReadFailure("目标连接查询未返回约定的单页结构")
    verified, rejected = {}, []
    for entry in page["observations"]:
        event, error = inspect_event(object_of(entry), selection)
        if event is None:
            rejected.append({"id": object_of(entry).get("id"), "reason": error})
            continue
        key = event["index"], event["id"]
        if key in verified and verified[key] != event:
            raise evidence.ReadFailure("同一索引和事件 ID 的原文冲突")
        verified[key] = event
    return sorted(verified.values(), key=lambda item: (item["observedAt"], item["id"])), rejected


async def observe(context):
    evidence = business("evidence")
    selected, receipts = plan(context), []
    if selected is None or context.shared["request_count"] > evidence.REQUEST_LIMIT - 3:
        return [context.evidence("targetConnection", "not_checked", {"status_detail": "NOT_ELIGIBLE", "gaps": ["端点、故障窗或完整归属核对预算未满足。"]})]
    window, device = selected["window"], selected["target"]
    try:
        readback = await context.read("master", "get_soc_asset_source_records", {"assetId": device["assetId"]}, receipts)
        records = evidence.object_rows(evidence.payload(readback))
        refs = {row.get("sourceRef") for row in records if row.get("source") == "edr_agent" and isinstance(row.get("sourceRef"), str)}
        if len(refs) != 1 or any(row.get("assetId") != device["assetId"] for row in records) or not identifier(next(iter(refs))):
            return [outcome(context, window, receipts, "BINDING_UNAVAILABLE", "未取得唯一资产采集来源，未查事件。")]
        source_ref = next(iter(refs))
        reply = await context.read("event", "search_event_evidence", search_arguments(selected), receipts, project=receipt_projection)
        page = evidence.payload(reply)
        observations, rejected = checked_page(page, selected)
        if not observations:
            kind = "OUT_OF_SCOPE" if rejected else "NO_MATCH" if page["complete"] else "QUERY_INCOMPLETE"
            return [outcome(context, window, receipts, kind, "未核出同连接目标入站事件。", rejected=rejected)]
        source_ids = {(item["observer"]["sourceAssetId"], item["observer"]["agentId"], item["observer"]["hostname"]) for item in observations}
        if len(source_ids) != 1:
            return [outcome(context, window, receipts, "SOURCE_MISMATCH", "同 IP 返回多个采集归属，未按地址默选。")]
        source_id, agent_id, hostname = next(iter(source_ids))
        response = await context.read("master", "get_soc_asset_source_identities_resolve", {"sourceAssetId": source_id, "externalId": agent_id}, receipts)
        binding = object_of(evidence.payload(response))
        observer = object_of(binding.get("observation"))
        if binding.get("identityStatus") != "LINKED" or str(binding.get("assetId")) != str(device["assetId"]) \
            or (observer.get("sourceRef"), observer.get("ip"), mac(observer.get("mac")), observer.get("hostname")) \
            != (source_ref, device["ip"], selected["target_mac"], hostname):
            return [outcome(context, window, receipts, "SOURCE_MISMATCH", "事件来源、网卡或地址与冻结资产不同。")]
        for row in observations:
            row["observer"].update(assetId=device["assetId"], sourceRef=source_ref)
        return [outcome(context, window, receipts, "CANDIDATE" if selected["candidate"] else "OBSERVED",
                        "已核对目标进程的入站观察；缺少原客户端失败和同请求应用处理证据。", observations, rejected, page["complete"])]
    except evidence.ReadFailure as error:
        return [outcome(context, window, receipts, "READ_FAILED", str(error))]


def outcome(context, window, receipts, detail, message, observations=(), rejected=(), complete=False):
    association = {"OBSERVED": "BOUND_OBSERVATION", "CANDIDATE": "CANDIDATE"}.get(detail, "UNVERIFIED")
    status = {"OBSERVED": "observed", "READ_FAILED": "failed"}.get(detail, "unknown")
    return context.evidence("targetConnection", status, {"status_detail": detail, "message": message, "source_query_window": window,
                            "target_connection": {"association": association, "observations": list(observations), "complete": complete},
                            "source_observations": [{"observedAt": item["observedAt"], "source": "Sysmon Event ID 3", "id": item["id"]} for item in observations],
                            "evidence": {"returned": len(observations) + len(rejected), "complete": complete, "rejected": list(rejected)},
                            "gaps": [{"status": detail, "reason": message}]}, receipts)
