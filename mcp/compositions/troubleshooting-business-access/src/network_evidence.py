"""只读取并核对配置模型、路径观察和已有事件。"""

import json
import re
from datetime import datetime, timezone

from hep_lfx import business


def mapping(value):
    return value if isinstance(value, dict) else {}


def connection(value):
    return {"srcIp": value["source"]["ip"], "dstIp": value["target"]["ip"], "port": value["port"], "protocol": value["protocol"]}


def same_pair(reply, requested):
    for direction, keys in (("source", ("srcIp", "sourceIp")), ("target", ("dstIp", "targetIp"))):
        if any(reply[key] != requested[direction]["ip"] for key in keys if key in reply):
            return False
    if any(reply[key] != requested["port"] for key in ("port", "dstPort") if key in reply):
        return False
    return "protocol" not in reply or str(reply["protocol"]).lower() == requested["protocol"]


def usable(reply):
    return isinstance(reply, dict) and not reply.get("error") and reply.get("success") is not False \
        and reply.get("collected") is not False and reply.get("complete") is not False and reply.get("truncated") is not True


def device_id(entry):
    raw = entry.get("deviceId", entry.get("id")) if isinstance(entry, dict) else entry
    return str(raw) if isinstance(raw, (str, int)) and re.fullmatch(r"[A-Za-z0-9_.:-]{1,96}", str(raw)) else None


def path_model(reply, requested):
    evidence = business("evidence")
    current = mapping(reply)
    diagnosis = mapping(current.get("diagnosis"))
    exact = not diagnosis or (same_pair(diagnosis, requested) and all(key in diagnosis for key in ("sourceIp", "targetIp", "port", "protocol")))
    translated = any(row.get("natApplied") is True or row.get("viaSrcIp", requested["source"]["ip"]) != requested["source"]["ip"]
                     or row.get("viaDstIp", requested["target"]["ip"]) != requested["target"]["ip"] for row in (current, diagnosis))
    unresolved = any(re.search(r"nat_snapshot_pending|nat_publication_incomplete|vip_unresolved", str(row.get("reason", "")), re.I)
                     or any(item.get("evidenceType") == "nat_snapshot" for item in evidence.object_rows(row.get("missingEvidence")))
                     or row.get("natCandidates") and row.get("natApplied") is not False for row in (current, diagnosis))
    route = current.get("routeOnlyPath")
    identifiers = [device_id(row) for row in route] if isinstance(route, list) else []
    trusted_scope = usable(reply) and same_pair(current, requested) and exact and (not diagnosis or usable(diagnosis))
    complete = bool(trusted_scope and not translated and not unresolved and isinstance(route, list) and None not in identifiers
                    and len(set(identifiers)) == len(identifiers) and (identifiers or current.get("reason") == "l2_same_segment"))
    metadata = [*evidence.object_rows(current.get("nodes")), *evidence.object_rows(current.get("devices")), *evidence.object_rows(route)]
    devices = [{"id": identifier, **next(({key: row[key] for key in ("name", "ip", "interface") if key in row}
                                         for row in metadata if device_id(row) == identifier), {})} for identifier in identifiers if complete]
    endpoints = [{"id": f'asset:{requested[which].get("assetId", requested[which]["ip"])}', "ip": requested[which]["ip"], "name": which}
                 for which in ("source", "target")]
    nodes = [endpoints[0], *devices, endpoints[1]]
    links = link_checks(current, nodes) if complete else []
    message = "已取得 SOC 有序配置路径，实际转发仍待核对。" if complete else "SOC 配置模型未核实完整的同连接路径。"
    facts = {"business_path": {"complete": complete, "nodes": nodes, "devices": devices, "status": "unknown", "message": message},
             "translated": translated, "translation_unresolved": unresolved, "devices": devices, "link_checks": links,
             "observation_mode": "SOC_LATEST", "gaps": list(current.get("gaps") or []), "message": message}
    if not complete or any(item["status"] == "unknown" for item in links):
        facts["gaps"].append({"reason": message})
    if trusted_scope and diagnosis and isinstance(current.get("networkPath"), dict):
        candidate = candidate_sections(current["networkPath"], requested)
        if candidate["candidates"]:
            facts["candidate_path"] = candidate
    return facts


def link_checks(current, nodes):
    evidence = business("evidence")
    edges = evidence.object_rows(current.get("edges"))
    result = []
    for first, second in zip(nodes, nodes[1:]):
        matches = [edge for edge in edges if str(edge.get("source", edge.get("from"))) == first["id"]
                   and str(edge.get("target", edge.get("to"))) == second["id"] and usable(edge)]
        edge = matches[0] if len(matches) == 1 else {}
        state = str(edge.get("status", edge.get("state", ""))).upper()
        result.append({"object": f'{first.get("name", first["id"])} → {second.get("name", second["id"])}',
                       "status": {"UP": "normal", "DOWN": "abnormal"}.get(state, "unknown"), "interface": edge.get("interface"),
                       "message": "既有配置模型记录，不推断原连接实测结果。"})
    return result


def candidate_sections(network, requested):
    evidence = business("evidence")
    candidates, devices, budget = [], {}, 64
    labels = mapping(network.get("deviceLabels"))
    for candidate in evidence.object_rows(network.get("candidates")):
        sections, members = [], set()
        for section in evidence.object_rows(candidate.get("sections")):
            stage = []
            for step in evidence.object_rows(section.get("steps")):
                from_id, to_id = device_id(step.get("from")), device_id(step.get("to"))
                if not from_id or not to_id or from_id == to_id or not budget:
                    continue
                budget -= 1
                members.update((from_id, to_id))
                node = lambda ident: {"id": ident, "name": str(labels.get(ident, ident))[:120],
                                      "ip": next((item["ip"] for item in (requested["source"], requested["target"]) if ident == f'asset:{item.get("assetId")}'), "")}
                stage.append({"from": node(from_id), "to": node(to_id), "fromPort": step.get("fromPort"), "toPort": step.get("toPort"), "evidence": step.get("evidence")})
            if stage:
                sections.append({"steps": stage})
        if sections:
            candidates.append({"complete": candidate.get("complete") is True and bool(budget), "sections": sections})
            for ref in candidate.get("firewallVids", []):
                if isinstance(ref, str) and ref in members:
                    ident = ref.removeprefix("asset:")
                    devices[ident] = {"id": ident, "name": str(labels.get(ref, ident))[:120]}
    return {"candidates": candidates, "devices": list(devices.values()), "gaps": list(network.get("gaps") or [])}


def policy_projection(reply, requested, devices):
    evidence = business("evidence")
    hops = evidence.object_rows(mapping(reply).get("hops"))
    ids = [item["id"] for item in devices]
    valid = usable(reply) and same_pair(reply, requested) and len({device_id(hop) for hop in hops}) == len(hops) \
        and all(device_id(hop) in ids for hop in hops)
    checks = []
    for device in devices:
        current = next((hop for hop in hops if device_id(hop) == device["id"] and same_pair(hop, requested) and usable(hop)), {}) if valid else {}
        verdict = str(current.get("verdict", "")).upper()
        state = "normal" if verdict in ("PERMIT", "ALLOW", "NO_TRANSIT_FILTER") else "abnormal" if verdict in ("DENY", "BLOCK", "DROP") else "unknown"
        checks.append({"object": device.get("name") or device["id"], "deviceId": device["id"], "status": state,
                       "verdict": verdict, "ruleId": current.get("ruleId"), "message": "配置规则与实际会话处理分别核对。"})
    return checks


def action(value):
    value = str(value).upper()
    return "ALLOW" if value in ("PASS", "PERMIT", "ALLOW") else "DENY" if value in ("BLOCK", "DENY", "DROP", "REJECT") else "UNKNOWN"


def flow_summary(reply, requested):
    if not usable(reply) or not same_pair(reply, requested) or reply.get("status") != "AVAILABLE":
        return None
    exact, destination = reply.get("exact"), reply.get("destination")
    if not isinstance(exact, list) or not isinstance(destination, list) or any(not isinstance(item, dict) for item in exact + destination):
        return None
    def matches(item):
        return same_pair(item, requested) and item.get("srcIp") == requested["source"]["ip"] and item.get("dstIp") == requested["target"]["ip"] \
            and item.get("dstPort") == requested["port"] and str(item.get("protocol", "")).lower() == requested["protocol"]
    if not all(matches(item) for item in exact):
        return None
    unique = {json.dumps(item, sort_keys=True): item for item in [*exact, *(item for item in destination if matches(item))]}
    return {"count": len(unique), "passed_count": sum(action(item.get("action")) == "ALLOW" for item in unique.values()),
            "failed_count": sum(action(item.get("action")) == "DENY" for item in unique.values())}


def event_projection(value, requested, start, end, placement, hop):
    evidence = business("evidence")
    if not isinstance(value, dict):
        return None
    moment, source_port = value.get("eventTimeMs"), value.get("srcPort")
    protocol, direction = str(value.get("protocol") or "").upper(), str(value.get("direction") or "").upper()
    if not evidence.integer(moment) or not start <= moment < end or value.get("dstIp") != requested["target"]["ip"] or value.get("dstPort") != requested["port"]:
        return None
    if value.get("srcIp") not in (None, "", requested["source"]["ip"]) or protocol not in ("", requested["protocol"].upper()) or direction in ("REVERSE", "RETURN"):
        return None
    if source_port is not None and (not evidence.positive_id(source_port) or source_port > 65535 or requested.get("sourcePort", source_port) != source_port):
        return None
    match = "EXACT" if value.get("srcIp") and source_port and protocol and direction == "FORWARD" else "PARTIAL"
    return {**{field: value.get(field) for field in ("index", "id", "observerIp", "srcIp", "srcPort", "dstIp", "dstPort", "ruleId", "eventTimeMs")},
            "match": match, "placement": placement, "hopIndex": hop, "protocol": protocol or None, "direction": direction or None,
            "action": action(value.get("action")), "reportedAction": evidence.redact(value.get("action"))}


def merge_events(grouped):
    rows, conflicts = [], 0
    compare = ("observerIp", "direction", "srcIp", "srcPort", "protocol", "action", "ruleId", "eventTimeMs")
    for copies in grouped.values():
        if any(item is None for item in copies) or any(len({item[field] for item in copies if item[field] is not None}) > 1 for field in compare):
            conflicts += 1
            continue
        selected = max(copies, key=lambda item: (item["match"] == "EXACT", item["action"] != "UNKNOWN", bool(item["observerIp"]), bool(item["ruleId"])))
        hops = {item["hopIndex"] for item in copies if item["hopIndex"] is not None}
        unassigned = len(hops) > 1 or any(item["placement"] == "UNASSIGNED" for item in copies)
        rows.append({**selected, "placement": "UNASSIGNED" if unassigned else "HOP" if hops else "CANDIDATE",
                     "hopIndex": next(iter(hops)) if len(hops) == 1 and not unassigned else None})
    return rows, conflicts


def traffic_projection(reply, requested, start, end):
    evidence = business("evidence")
    value = mapping(reply)
    traffic = mapping(value.get("trafficEvidence"))
    statuses = (value.get("status"), traffic.get("status"))
    bound = same_pair(value, requested) and value.get("sourceIp") == requested["source"]["ip"] and value.get("targetIp") == requested["target"]["ip"] \
        and value.get("port") == requested["port"] and str(value.get("protocol", "")).lower() == requested["protocol"]
    window = value.get("probeWindowRequested") is True and (traffic.get("windowStartMs"), traffic.get("windowEndMs")) == (start, end)
    eligible = bound and window and traffic.get("scope") == "OPNSENSE_DECISIONS" and all(item in ("AVAILABLE", "PARTIAL", "TRUNCATED") for item in statuses)
    grouped, excluded = {}, 0
    sources = [(traffic.get("unassigned"), "UNASSIGNED", None)]
    sources += [(item.get("observations"), "HOP", index) for index, item in enumerate(evidence.object_rows(traffic.get("hops")))]
    sources += [(item["observations"], "CANDIDATE", None) for item in evidence.object_rows(value.get("candidatePolicies")) if "observations" in item]
    if eligible:
        for items, placement, hop in sources:
            for item in evidence.object_rows(items):
                address = (item.get("index"), item.get("id"))
                if not all(isinstance(part, str) and part.strip() for part in address):
                    excluded += 1
                    continue
                grouped.setdefault(address, []).append(event_projection(item, requested, start, end, placement, hop))
    observations, conflicts = merge_events(grouped)
    exact = [item for item in observations if item["match"] == "EXACT"]
    passed, denied = (sum(item["action"] == state for item in exact) for state in ("ALLOW", "DENY"))
    page = mapping(traffic.get("pagination"))
    total = page.get("total", traffic.get("total"))
    incomplete = bool(traffic.get("truncated") or page.get("hasMore") or page.get("nextCursor") or any(item in ("PARTIAL", "TRUNCATED") for item in statuses)
                      or evidence.integer(total) and total != len(observations))
    complete = eligible and not incomplete and not (excluded + conflicts) and evidence.integer(total) and page.get("hasMore") is False and page.get("nextCursor") is None
    status = "INCOMPLETE" if incomplete else "COMPLETE" if complete else "UNKNOWN"
    gaps = [{"status": "WINDOW_MISMATCH" if not window else "CONNECTION_MISMATCH" if not bound else "UNAVAILABLE", "reason": "原连接、原查询窗或上游流量观测合同未核实。"}] if not eligible else []
    if status != "COMPLETE":
        gaps.append({"status": "PAGINATION_" + status, "reason": "现有片段不能视为完整历史记录。"})
    if denied:
        gaps.append({"status": "NO_END_TO_END_FAILURE", "reason": "设备拒绝记录不能证明同次端到端失败或确认根因。"})
    return {"status": statuses[0], "trafficStatus": statuses[1], "scope": traffic.get("scope"), "connectionMatches": bound,
            "windowMatches": window, "probeWindowRequested": value.get("probeWindowRequested"), "sameSessionConfirmed": value.get("sameSessionConfirmed"),
            "requestedWindow": {"startMs": start, "endMs": end}, "returnedWindow": {"startMs": traffic.get("windowStartMs"), "endMs": traffic.get("windowEndMs")},
            "logQueryAttempts": value.get("logQueryAttempts"), "observations": observations, "confirmedPath": [], "pagination": {"status": status, "total": total},
            "policyBlock": {"status": "SUPPORTED" if denied else "UNKNOWN", "confirmed": False}, "gaps": gaps, "detailReads": [],
            "flowSummary": {"exact": len(exact), "partial": len(observations) - len(exact), "allowed": passed, "denied": denied,
                            "unknownAction": len(exact) - passed - denied, "excluded": excluded + conflicts}}


def detail_event(data, event):
    evidence = business("evidence")
    if not isinstance(data, dict) or data.get("index") != event["index"] or data.get("id") != event["id"] or data.get("found") is not True:
        return None
    source = mapping(data.get("source"))
    ocsf = mapping(source.get("ocsf"))
    device, src, dst, conn = (mapping(ocsf.get(key)) for key in ("device", "src_endpoint", "dst_endpoint", "connection_info"))
    raw = mapping(mapping(ocsf.get("unmapped")).get("opnsense"))
    times = [item for item in (source.get("time"), ocsf.get("time")) if item is not None]
    moment = event["eventTimeMs"]
    if not times or any(item != moment for item in times) or not event.get("observerIp") or device.get("ip") != event["observerIp"]:
        return None
    left, right = (src.get("ip"), src.get("port")), (dst.get("ip"), dst.get("port"))
    rule = mapping(ocsf.get("firewall_rule")).get("uid")
    if left != (event["srcIp"], event["srcPort"]) or right != (event["dstIp"], event["dstPort"]) or action(raw.get("action")) != event["action"] \
        or str(conn.get("protocol_name", "")).upper() != event["protocol"] or event.get("ruleId") is not None and event["ruleId"] != rule:
        return None
    return {"eventTimeMs": moment, "deviceUid": device.get("uid"), "observerIp": device["ip"], "interfaceName": device.get("interface_name"),
            "interfaceDirection": raw.get("direction"), "directionId": conn.get("direction_id"), "reportedAction": raw.get("action"),
            "ruleId": rule, "message": evidence.redact(ocsf.get("message"))}


def iso_milliseconds(value):
    return datetime.fromtimestamp(value / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
