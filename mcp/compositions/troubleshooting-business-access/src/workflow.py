"""按冻结连接采集已有的业务访问证据。"""

from datetime import timedelta
from functools import partial

from hep_lfx import business, fixed_composition

SIDES = ("source", "target")
OPERATIONS = {
    "master": {"list_soc_asset": "GET", "get_soc_asset_by_asset_id": "GET", "get_soc_asset_port_evidence": "GET",
               "get_soc_asset_collection_capability": "GET", "get_soc_asset_source_records": "GET",
               "get_soc_asset_source_identities_resolve": "GET"},
    "detect": {"list_detect_alert": "GET", "get_detect_alert_group_members": "GET"},
    "graph": {"get_reachability_path_by_ip": "GET", "get_graph_path_query": "GET", "get_reachability_acl_hit": "GET",
              "get_graph_path_evidence": "GET", "get_reachability_policy_flow_evidence": "GET", "get_reachability_route_candidates": "GET"},
    "event": {"get_event_by_id": "GET", "search_event_evidence": "/event/evidence/search"},
    "response": {"get_resp_action_defs": "GET", "get_resp_actions_target_candidates": "GET"},
}

RULES = [
    ("source-abnormal", "源端异常", [("source-online", False)], [("source-online", True)],
     [("source-system-state", "failed"), ("source-interface-state", "down")]),
    ("target-offline", "目标离线", [("target-online", False)], [("target-online", True)],
     [("target-power-state", "off"), ("target-management-state", "unreachable")]),
    ("service-not-listening", "服务未监听", [("listener-state", "not-listening")], [("listener-state", "listening")], []),
    ("policy-block", "策略阻挡", [("path-verdict", "DENY"), ("path-verdict", "BLOCKED"), ("verified-path-event", "DENY")],
     [("path-verdict", "ALLOW"), ("path-verdict", "REACHABLE")], [("policy-match", "deny"), ("policy-enforcement", "drop")]),
    ("link-abnormal", "链路异常", [("path-verdict", "UNREACHABLE")], [("path-verdict", "REACHABLE")],
     [("interface-carrier", "down"), ("adjacent-link-state", "down")]),
    ("authentication", "认证问题", [("business-auth", "failed")], [("business-auth", "passed")],
     [("business-auth", "failed"), ("business-auth-log", "rejected")]),
    ("insufficient-evidence", "证据不足", [], [], []),
]


def prepare(value, config, _context):
    evidence = business("evidence")
    for side in SIDES:
        evidence.endpoint(value.get(side))
    if value.get("protocol") not in ("tcp", "udp") or not valid_port(value.get("port")) or "sourcePort" in value and not valid_port(value["sourcePort"]):
        raise ValueError("须提供已核对的协议和单个有效目的端口，源端口可选")
    prepared = evidence.prepared(value, "soc-existing-business-access", RULES)
    scope = prepared["scope"]
    scope.update(tool_pool_version="v1", protocol=value["protocol"], port=value["port"], source=dict(value["source"]), target=dict(value["target"]),
                 policy={"readonly": True, "active_probes": False, "automatic_remediation": False, "request_limit": evidence.REQUEST_LIMIT})
    time = scope["time"]
    if config.get("options", {}).get("lookupRecent") is True and value["protocol"] == "tcp" and time["query_window"] is None:
        end = evidence.time_of(time["observation_requested_at"])
        start = end - timedelta(minutes=10)
        time["initial_log_window"] = {"from": start.isoformat(timespec="milliseconds").replace("+00:00", "Z"), "to": time["observation_requested_at"]}
    return prepared


def valid_port(value):
    return type(value) is int and 1 <= value <= 65535


def last_fact(context, check):
    return next((fact for fact in reversed(list(context.shared["facts"].values())) if fact["check"] == check), {})


def window(context):
    time = context.shared["scope"]["time"]
    return time.get("query_window") or time.get("initial_log_window")


def allowed(context, alias):
    connection = context.config.get("connections", {}).get(alias)
    return connection and connection not in context.loop.get("denied_sources", [])


def endpoint_label(asset):
    return {key: asset[key] for key in ("assetId", "ip", "hostname", "assetType", "hostAssetId", "physicalVirtual", "managementObject") if key in asset}


def endpoint_projection(requested, candidates):
    related = {item["assetId"]: item for item in candidates if item.get("ip") == requested["ip"]}
    ownership = []
    for ident, item in related.items():
        host = related.get(item.get("hostAssetId"), {})
        if str(item.get("assetType", "")).lower() == "waf" and host.get("assetId") != ident and str(host.get("assetType", "")).lower() in ("host", "server"):
            ownership.append({"componentAssetId": ident, "hostAssetId": host["assetId"]})
    children = {item["componentAssetId"] for item in ownership}
    selectable = sorted((item for item in related.values() if "assetId" in requested or item["assetId"] not in children), key=lambda item: item["assetId"])
    selected = related.get(requested["assetId"]) if "assetId" in requested else selectable[0] if len(selectable) == 1 else None
    evidence = business("evidence")
    conflicts = [item["assetId"] for item in candidates if item.get("ip") != requested["ip"]
                 and any(row.get("ip") == requested["ip"] for row in evidence.object_rows(item.get("ips")))]
    status = "resolved" if selected else "ambiguous" if "assetId" not in requested and len(selectable) > 1 else "not_found"
    detail = {"requested": requested, "status": status, "ownership": ownership, "candidates": [endpoint_label(item) for item in selectable],
              "secondary_address_conflicts": conflicts}
    if selected:
        detail["selected"] = endpoint_label(selected)
    else:
        detail["reason"] = "多个独立同 IP 资产，需确认 assetId。" if status == "ambiguous" else "未取得与冻结 IP 和所选 ID 匹配的资产。"
    return selected, detail


async def identity(context):
    evidence = business("evidence")
    identities, receipts = {}, []
    shared = context.shared
    for side in SIDES:
        requested = shared["input"][side]
        try:
            rows = await evidence.asset_pages(context, requested, receipts, include_units=True)
            selected, detail = endpoint_projection(requested, rows)
            if selected:
                shared["assets"][side] = selected
                shared["scope"][side] = {"assetId": selected["assetId"], "ip": selected["ip"]}
            identities[side] = detail
        except evidence.ReadFailure as error:
            identities[side] = {"requested": requested, "status": "failed", "reason": str(error), "candidates": []}
    count = len(shared["assets"])
    gaps = [{"side": side, "status": item["status"], "reason": item["reason"]} for side, item in identities.items() if item["status"] != "resolved"]
    return [context.evidence("unique-endpoints", {2: "observed", 1: "partial", 0: "unknown"}[count],
            {"endpoint_identities": identities, "identity": {side: "resolved" if side in shared["assets"] else "unknown" for side in SIDES},
             "message": "按精确主 IP 和已核资产关联区分两端对象。", "gaps": gaps}, receipts)]


def address_ready(context, side):
    identity = last_fact(context, "unique-endpoints").get("endpoint_identities", {}).get(side, {})
    requested = context.shared["input"][side]
    return bool(context.shared["assets"].get(side) or identity.get("status") == "not_found" and "assetId" not in requested
                and not identity.get("secondary_address_conflicts") and identity.get("requested", {}).get("ip") == requested["ip"])


def pair_ready(context, alias):
    return allowed(context, alias) and all(address_ready(context, side) for side in SIDES)


def same_scope_time(value, local):
    evidence = business("evidence")
    if local and isinstance(value, str) and evidence.time_of(value) is None:
        return evidence.time_of(value + "Z")
    return evidence.time_of(value)


def current_signal(row, state):
    if row.get("source") != "PROBE_OR_COLLECTION_CONFIRMATION" or row.get("validity") != "CURRENT":
        return False
    outcome = str(row.get("outcome", "")).lower()
    if outcome not in ("reachable", "unreachable") or row.get("supportsOnline") is not (outcome == "reachable"):
        return False
    times = [row.get("observedAt"), state.get("evaluatedAt"), row.get("validUntil")]
    local = state.get("timeBasis") == "DATABASE_LOCAL" and all(business("evidence").time_of(value) is None for value in times)
    observed, evaluated, valid_until = (same_scope_time(value, local) for value in times)
    return observed is not None and evaluated is not None and valid_until is not None and observed <= evaluated < valid_until


async def status(context, side):
    evidence = business("evidence")
    asset, receipts = context.shared["assets"][side], []
    try:
        current = evidence.payload(await context.read("master", "get_soc_asset_by_asset_id", {"assetId": asset["assetId"]}, receipts))
        if not isinstance(current, dict) or (current.get("assetId"), current.get("ip")) != (asset["assetId"], asset["ip"]):
            raise evidence.ReadFailure("状态回执与冻结端点不一致")
        state = current.get("stateEvidence") or {}
        signals = [row for row in evidence.object_rows(state.get("signals")) if current_signal(row, state)]
        online = current.get("online")
        conflict = len({row["supportsOnline"] for row in signals}) > 1 or type(online) is bool and any(row["supportsOnline"] != online for row in signals)
        object_id = f'asset:{asset["assetId"]}'
        receipt = receipts[-1]
        proof = signals[0] if signals and not conflict else None
        atoms = []
        if proof:
            atoms.append(evidence.atom(receipt, 0, object_id, f"{side}-online", proof["supportsOnline"], proof["observedAt"], receipt["serverId"]))
        if not conflict and current.get("complete") is not False and not current.get("error"):
            atoms.extend(row for row in evidence.normalize_atoms(current, receipt, object_id) if row["predicate"] == f"{side}-interface-state")
        reason = "SOC 最新记录提供状态支持；实际原连接结果仍待核对。" if proof else "仅有状态标签或冲突，不能确认该设备响应。"
        return [context.evidence(f"{side}-soc-state", "observed" if proof else "unknown", {"assetId": asset["assetId"], "ip": asset["ip"],
                "reported_state": online, "observation_mode": "SOC_LATEST", "source_observations": signals, "atoms": atoms,
                "conflicts": ["状态标签和当前观测冲突"] if conflict else [], "message": reason, "gaps": [reason]}, receipts)]
    except evidence.ReadFailure as error:
        return [context.evidence(f"{side}-soc-state", "failed", {"assetId": asset["assetId"], "ip": asset["ip"], "error": str(error)}, receipts)]


async def alerts(context, side):
    receipts = []
    status, facts = await business("alerts").alerts(context, context.shared["assets"][side], window(context), receipts)
    return [context.evidence(f"{side}-alerts", status, facts, receipts)]


async def configuration_path(context):
    evidence = business("evidence")
    network = business("network")
    inputs = {**context.shared["input"], **context.shared["assets"]}
    receipts = []
    route, exact, errors = {}, {}, []
    arguments = network.connection(inputs)
    pair = {key: arguments[key] for key in ("srcIp", "dstIp")}
    try:
        route = evidence.payload(await context.read("graph", "get_reachability_path_by_ip", pair, receipts))
    except evidence.ReadFailure as error:
        errors.append({"reason": str(error)})
    facts = network.path_model(route, inputs)
    if not facts["business_path"]["complete"] or any(row["status"] == "unknown" for row in facts["link_checks"]):
        try:
            exact = evidence.payload(await context.read("graph", "get_graph_path_query", {**arguments, "includeNetworkPath": True}, receipts))
            candidate = network.path_model(exact, inputs)
            if candidate["business_path"]["complete"] and not facts["translated"] and not facts["business_path"]["complete"]:
                facts = candidate
            if candidate.get("candidate_path"):
                facts["candidate_path"] = candidate["candidate_path"]
            facts["translated"] |= candidate["translated"]
            facts["translation_unresolved"] |= candidate["translation_unresolved"]
        except evidence.ReadFailure as error:
            errors.append({"reason": str(error)})
    ordered = facts["business_path"]["complete"]
    devices = facts["devices"] if ordered else facts.get("candidate_path", {}).get("devices", [])
    if devices and not any(row.get("http_status") in (401, 403) for row in receipts):
        try:
            rules = evidence.payload(await context.read("graph", "get_reachability_acl_hit", {**arguments, "devices": ",".join(item["id"] for item in devices)}, receipts))
            facts["policy_checks" if ordered else "candidate_policy_checks"] = network.policy_projection(rules, inputs, devices)
        except evidence.ReadFailure as error:
            errors.append({"reason": str(error)})
    facts["gaps"].extend(errors)
    return [context.evidence("configuration-path", "partial" if errors else "observed" if ordered or facts.get("candidate_path") else "unknown", facts, receipts)]


async def history(context):
    evidence, network = business("evidence"), business("network")
    inputs, receipts = context.shared["input"], []
    time = window(context)
    start, end = [round(evidence.time_of(time[key]).timestamp() * 1000) for key in ("from", "to")]
    arguments = {**network.connection(inputs), "probeStartMs": start, "probeEndMs": end}
    try:
        response = evidence.payload(await context.read("graph", "get_graph_path_evidence", arguments, receipts))
        traffic = network.traffic_projection(response, inputs, start, end)
    except evidence.ReadFailure as error:
        return [context.evidence("pathEvidence", "failed", {"error": str(error), "source_query_window": time}, receipts)]
    facts = [context.evidence("pathEvidence", "observed" if traffic["flowSummary"]["exact"] else "unknown",
             {"path_traffic": traffic, "status_detail": traffic["trafficStatus"], "source_query_window": time, "gaps": traffic["gaps"]}, receipts)]
    options = [row for row in traffic["observations"] if row["match"] == "EXACT" and row["observerIp"]
               and (inputs.get("includeEventDetail") is True or context.shared["scope"]["time"].get("initial_log_window") and row["action"] == "DENY")]
    if options and allowed(context, "event") and context.config["connections"]["event"] == "ai-soc-event":
        chosen = max(options, key=lambda row: (row["action"] == "DENY", row["eventTimeMs"]))
        facts.append(await event_details(context, chosen, facts[0]["id"]))
    return facts


async def event_details(context, event, parent):
    evidence, network = business("evidence"), business("network")
    receipts = []
    identity = {"index": event["index"], "id": event["id"]}
    fields = {"path_fact_id": parent, "event_ref": identity}
    try:
        response = evidence.payload(await context.read("event", "get_event_by_id", identity, receipts))
        detail = network.detail_event(response, event)
        if detail is None:
            return context.evidence("path-event-detail", "unknown", {**fields, "detail_reads": [{"status": "MISMATCH"}],
                                    "gaps": ["事件原文与所选 index、ID、对象或时点不符。"]}, receipts)
        atoms = []
        inputs = context.shared["input"]
        if event["action"] == "DENY":
            atoms.append(evidence.atom(receipts[-1], 0, pair_id(inputs), "verified-path-event", "DENY", network.iso_milliseconds(event["eventTimeMs"]), event["observerIp"]))
        return context.evidence("path-event-detail", "observed", {**fields, "detail_reads": [{"status": "VERIFIED"}],
                                "event_detail": detail, "atoms": atoms}, receipts)
    except evidence.ReadFailure as error:
        return context.evidence("path-event-detail", "failed", {**fields, "error": str(error)}, receipts)


def pair_id(value):
    return f'pair:{value["source"]["ip"]}->{value["target"]["ip"]}'


async def readonly(context, check, alias, operation, arguments):
    evidence = business("evidence")
    receipts = []
    try:
        response = evidence.payload(await context.read(alias, operation, arguments, receipts))
        fields = {"evidence": response, "status_detail": response.get("status") if isinstance(response, dict) else "UNKNOWN",
                  "message": "保存现有来源的查询结果；实际业务响应仍待核对。"}
        if check == "portEvidence":
            fields.update(port_projection(context, response, receipts[-1]))
        if check == "policyEvidence":
            summary = business("network").flow_summary(response, context.shared["input"])
            fields.update(flow_summary=summary, gaps=["SOC 查询窗流量不是原客户端同次失败或当前访问实测。"])
        return [context.evidence(check, "unknown", fields, receipts)]
    except evidence.ReadFailure as error:
        return [context.evidence(check, "failed", {"error": str(error)}, receipts)]


def port_projection(context, response, receipt):
    evidence = business("evidence")
    inputs = context.shared["input"]
    if not isinstance(response, dict):
        return {"status_detail": "UNKNOWN", "gaps": ["端口回执未核对对象及服务。"]}
    target_id = (context.shared["assets"].get("target") or inputs["target"]).get("assetId")
    matches = (response.get("ip"), response.get("port"), str(response.get("protocol", "")).lower()) == (inputs["target"]["ip"], inputs["port"], inputs["protocol"]) \
        and (target_id is None or all(response[key] == target_id for key in ("assetId", "targetAssetId") if key in response))
    status = response.get("status") if matches and business("network").usable(response) else "UNKNOWN"
    if status in ("OPEN", "CLOSED", "NO_RECORD", "UNKNOWN"):
        return {"status_detail": status, "gaps": ["未取得可确认监听结论的原子；无记录不表示未监听。"]}
    atoms = evidence.normalize_atoms(response, receipt, pair_id(inputs), inputs["target"]["ip"], inputs["port"], inputs["protocol"])
    atoms = [item for item in atoms if item["predicate"] in ("listener-state", "service-state")]
    if len({item["value"] for item in atoms if item["predicate"] == "listener-state" and isinstance(item["value"], str)}) > 1:
        return {"status_detail": "UNKNOWN", "gaps": ["监听记录冲突。"]}
    return {"status_detail": status, "atoms": atoms, "gaps": ["既有监听记录未证明原访问进程处理结果。"]}


async def eligibility(context):
    evidence = business("evidence")
    inputs, receipts = context.shared["input"], []
    source = {"ip": inputs["source"]["ip"], "provider": "SOC", "status": "ENDPOINT_UNVERIFIED", "reason": "原端点未唯一核实。"}
    target = {"ip": inputs["target"]["ip"], "status": "LOCAL_BINDING_CHECK", "reason": "保留已查的目标监听记录及其实际观察位置。"}
    if address_ready(context, "source"):
        try:
            actions = evidence.rows(await context.read("response", "get_resp_action_defs", {}, receipts))
            choices = [item for item in actions if isinstance(item, dict) and item.get("actionKey") == "diagnose-source-tcp"]
            action = choices[0] if len(choices) == 1 else {}
            if action.get("enabled") is True and action.get("agentExecutable") is True and action.get("execKind") == "DEVICE_DISPATCH":
                candidates = evidence.rows(await context.read("response", "get_resp_actions_target_candidates", {"actionKey": "diagnose-source-tcp"}, receipts))
                matches = [item for item in candidates if isinstance(item, dict) and item.get("mode") == "device" and item.get("ip") == source["ip"]
                           and isinstance(item.get("value"), str) and item["value"].strip()]
                state = "AUTHORIZATION_REQUIRED" if len(matches) == 1 else "AMBIGUOUS_DEVICE" if matches else "NO_ELIGIBLE_DEVICE"
                source.update(status=state, reason="仅保存已有目录的原端点资格；本组合没有下发或执行动作。")
            else:
                source.update(status="NO_REGISTERED_PROVIDER", reason="未找到唯一可用的源端能力目录。")
        except evidence.ReadFailure:
            source.update(status="DISCOVERY_FAILED", reason="未读取到源端能力目录。")
    return [context.evidence("endpointVerification", "unknown", {"endpoint_verification": {"source": source, "target": target},
            "gaps": [{"status": "not_executed", "reason": item["reason"]} for item in (source, target)]}, receipts)]


def offline_cause(context):
    return next((item for item in context.shared["causes"] if item["id"] in ("source-abnormal", "target-offline") and item["status"] == "supported"), None)


async def availability(context):
    dependency = next((item for item in context.config.get("options", {}).get("fixedDependencies", [])
                       if item["compositionId"] == "troubleshooting-device-offline"), None)
    cause = offline_cause(context)
    side = "source" if cause["id"] == "source-abnormal" else "target"
    target = context.shared["assets"][side]
    actual = {"asset": {"ip": target["ip"], "assetId": target["assetId"]}}
    actual.update(context.shared["scope"]["time"].get("query_window") or {})
    if not dependency:
        return [context.evidence("fixed-availability", "unavailable", {"gaps": ["当前组合没有已绑定设备可用性固定版本。"]})]
    try:
        child = await fixed_composition(dependency["compositionId"], dependency["versionId"], actual)
    except RuntimeError as error:
        context.loop["offline_reuse"] = {**dependency, "status": "failed", "cause": cause["id"]}
        return [context.evidence("fixed-availability", "unknown", {"fixed_dependency": dependency, "error": str(error),
                                 "gaps": ["未取得固定子诊断回执，父诊断继续保留已得事实。"]})]
    evidence = business("evidence")
    child_run = child.get("run_id") if isinstance(child, dict) else None
    if not isinstance(child_run, str) or not child_run:
        return [context.evidence("fixed-availability", "unknown", {"fixed_dependency": dependency, "gaps": ["子诊断未返回可核 Run。"]})]
    atoms = [row for fact in evidence.object_rows(child.get("items")) for row in evidence.object_rows(fact.get("atoms"))
             if row.get("object_id") == f'asset:{target["assetId"]}' and row.get("predicate") == "soc-online"
             and row.get("provenance_verified") is True and evidence.time_of(row.get("observed_at")) is not None]
    mapped = [{**item, "id": f'child:{child_run}:{item.get("id", index)}', "predicate": f"{side}-online", "cause_id": cause["id"], "child_run_id": child_run}
              for index, item in enumerate(atoms)]
    context.loop["offline_reuse"] = {**dependency, "status": "completed", "child_run_id": child_run, "cause": cause["id"], "mapped_atoms": len(mapped)}
    return [context.evidence("fixed-availability", "observed" if mapped else "unknown", {"fixed_dependency": dependency, "assetId": target["assetId"],
            "availability": {"run_id": child_run, "status": child.get("status"), "conclusion": child.get("conclusion")}, "atoms": mapped,
            "gaps": ["仅纳入同设备、带时间且来源可核的状态原子；子诊断原因不直接成为业务根因。"]})]


def inspect_endpoint_needed(context):
    port = last_fact(context, "portEvidence")
    request = context.shared["input"]
    target = last_fact(context, "unique-endpoints").get("endpoint_identities", {}).get("target", {})
    return (request["protocol"] == "tcp" and context.config.get("connections", {}).get("response") == "ai-soc-response"
            and allowed(context, "response") and (port.get("status_detail") == "NO_RECORD" or target.get("status") == "not_found"
            or any(item["status"] == "conflict" for item in context.shared["causes"]) or bool(port and not window(context))))


def checks(context):
    check = business("loop").Check
    inputs = context.shared["input"]
    connection = business("network").connection(inputs)
    pair = {key: connection[key] for key in ("srcIp", "dstIp")}
    checks = {"identity": check("唯一核对冻结端点", 100, lambda ctx: not last_fact(ctx, "unique-endpoints"), identity),
              "pathEvidence": check("读取原时间窗内已有路径观察", 86, lambda ctx: pair_ready(ctx, "graph") and window(ctx), history),
              "path": check("核对同连接已有配置路径、接口及策略", 85, lambda ctx: pair_ready(ctx, "graph"), configuration_path),
              "portEvidence": check("核对冻结目标端口的已有监听记录", 70, lambda ctx: allowed(ctx, "master") and address_ready(ctx, "target"),
                                    partial(readonly, check="portEvidence", alias="master", operation="get_soc_asset_port_evidence",
                                            arguments={"ip": inputs["target"]["ip"], "port": inputs["port"], "protocol": inputs["protocol"]})),
              "targetConnection": check("复核原故障窗的目标侧入站观察", 69, lambda ctx: allowed(ctx, "event") and allowed(ctx, "master") and business("target").plan(ctx),
                                        business("target").observe),
              "policyEvidence": check("读取原连接已有策略流量记录", 65, lambda ctx: pair_ready(ctx, "graph"),
                                      partial(readonly, check="policyEvidence", alias="graph", operation="get_reachability_policy_flow_evidence", arguments=connection)),
              "routeEvidence": check("读取原端点已有候选路由", 50, lambda ctx: pair_ready(ctx, "graph"),
                                     partial(readonly, check="routeEvidence", alias="graph", operation="get_reachability_route_candidates", arguments=pair)),
              "availability": check("固定版本设备可用性复核", 95, lambda ctx: len(ctx.shared["assets"]) == 2 and offline_cause(ctx), availability),
              "endpointVerification": check("查看原客户端已登记取证资格", 37, inspect_endpoint_needed, eligibility)}
    for side in SIDES:
        checks[side + "State"] = check(f"核对{side}当前 SOC 状态", 80, partial(has_asset, side=side, alias="master"), partial(status, side=side))
        checks[side + "Alerts"] = check(f"读取{side}历史窗告警", 40, partial(can_read_alerts, side=side), partial(alerts, side=side))
    target = context.shared["assets"].get("target", {}).get("assetId")
    if target:
        checks["collectionCapability"] = check("读取疑似离线目标的既有采集适用性", 90, collection_needed,
                                               partial(readonly, check="collectionCapability", alias="master", operation="get_soc_asset_collection_capability", arguments={"assetId": target}))
    return checks


def has_asset(context, side, alias):
    return allowed(context, alias) and context.shared["assets"].get(side)


def can_read_alerts(context, side):
    return has_asset(context, side, "detect") and window(context) and all(address_ready(context, item) for item in SIDES)


def collection_needed(context):
    cause = offline_cause(context)
    source = last_fact(context, "endpointVerification").get("endpoint_verification", {}).get("source", {})
    return allowed(context, "master") and (cause and cause["id"] == "target-offline" or source.get("status") in ("NO_REGISTERED_PROVIDER", "NO_ELIGIBLE_DEVICE", "DISCOVERY_FAILED"))


def blocker(context):
    if context.config.get("connections", {}).get("master") in context.loop.get("denied_sources", []):
        return "资产主来源拒绝访问；未更换连接或继续依赖身份的查询。"
    identities = last_fact(context, "unique-endpoints").get("endpoint_identities", {})
    if any(item.get("status") == "ambiguous" for item in identities.values()):
        ready = business("loop").available(context, {key: value for key, value in checks(context).items() if key.endswith("State")})
        if not ready:
            return "未能唯一核对端点；请在同 IP 资产中确认实际对象。"
    return None


def assess(context, facts):
    evidence = business("evidence")
    attempted = [receipt for receipt in context.shared["receipts"].values() if receipt.get("http_status") in (401, 403)
                 or receipt.get("error_code") in ("401", "403", "FORBIDDEN", "UNAUTHORIZED")]
    previous = context.loop.get("denied_sources", [])
    context.loop["denied_sources"] = list(dict.fromkeys([*previous, *(item["serverId"] for item in attempted if item.get("serverId"))]))
    atoms = [row for fact in facts for row in fact["atoms"]]
    results = []
    for rule in RULES:
        side = {"source-abnormal": "source", "target-offline": "target"}.get(rule[0])
        object_id = f'asset:{context.shared["assets"].get(side, {}).get("assetId")}' if side else pair_id(context.shared["input"])
        time = context.shared["scope"]["time"].get("query_window") if rule[0] == "service-not-listening" else None
        results.append(evidence.candidate(rule, atoms, object_id, time))
    return results


def report(context, terminal):
    result = business("report").result("business-access", context, terminal)
    result["playbook"] = "soc-existing-business-access"
    result["endpoint_identities"] = last_fact(context, "unique-endpoints").get("endpoint_identities", {})
    result["unexecuted_checks"] = [name for name, item in checks(context).items() if business("loop").key(context, name, item) not in context.loop["attempts"]]
    result["business_path"] = last_fact(context, "configuration-path").get("business_path")
    result["flow_summary"] = last_fact(context, "policyEvidence").get("flow_summary")
    result["path_traffic"] = last_fact(context, "pathEvidence").get("path_traffic")
    result["field_checks"] = []
    return result


async def propose(context, options):
    evidence = business("evidence")
    inputs = context.shared["input"]
    arguments = business("network").connection(inputs)
    pair = {key: arguments[key] for key in ("srcIp", "dstIp")}
    allowed_checks = {
        "portEvidence": ("master", "get_soc_asset_port_evidence", {"ip": inputs["target"]["ip"], "port": inputs["port"], "protocol": inputs["protocol"]}),
        "routeEvidence": ("graph", "get_reachability_route_candidates", pair),
        "policyEvidence": ("graph", "get_reachability_policy_flow_evidence", arguments),
    }
    if window(context):
        current = window(context)
        start, end = [round(evidence.time_of(current[key]).timestamp() * 1000) for key in ("from", "to")]
        allowed_checks["pathEvidence"] = ("graph", "get_graph_path_evidence", {**arguments, "probeStartMs": start, "probeEndMs": end})
    target_id = context.shared["assets"].get("target", {}).get("assetId")
    if target_id:
        allowed_checks["collectionCapability"] = ("master", "get_soc_asset_collection_capability", {"assetId": target_id})
    return await business("loop").controlled_proposal(context, options, allowed_checks)


async def run(name, value, node):
    context = business("evidence").DiagnosticRun(node, OPERATIONS)
    return await business("loop").step(context, name, value, checks(context), assess, blocker, report, propose)
