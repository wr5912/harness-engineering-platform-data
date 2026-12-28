"""选择已核设备，以原生逐轮画布汇集既有 SOC 记录。"""

from datetime import timedelta

from hep_lfx import business

OPERATIONS = {
    "master": {"list_soc_asset": "GET", "get_soc_asset_by_asset_id": "GET", "get_soc_asset_collection_capability": "GET"},
    "detect": {"list_detect_alert": "GET", "get_detect_alert_group_members": "GET"},
    "graph": {"get_graph_path_query": "GET"},
    "ingest": {"get_ingest_devices_by_asset_by_asset_id": "GET", "get_admin_ingest_devices_run_state": "GET",
               "get_admin_ingest_devices_plugin_configs": "GET"},
}

RULES = [
    ("device-offline", "设备当前离线", [("soc-online", False)], [("soc-online", True)], []),
    ("management-unreachable", "管理路径不可达", [("management-state", "unreachable")], [("management-state", "reachable")], []),
    ("collection-interrupted", "采集链中断", [("collection-state", "interrupted")], [("collection-state", "healthy")], []),
    ("network-link-abnormal", "网络链路异常", [("network-state", "unreachable")], [("network-state", "reachable")], []),
    ("soc-data-not-updated", "SOC 数据未更新", [("synchronization-state", "stale")], [("synchronization-state", "current")], []),
    ("identity-gap", "资产身份或管理对象缺口", [("identity-state", "ambiguous")], [("identity-state", "unique")], []),
]


def prepare(value, _config, _context):
    evidence = business("evidence")
    evidence.endpoint(value.get("asset"))
    if "observer" in value:
        evidence.endpoint(value["observer"])
    return evidence.prepared(value, "soc-existing-device-availability", RULES)


def scope(context):
    return context.shared["scope"]


def asset(context):
    return scope(context).get("asset")


def saved_check(context, check):
    return next((fact for fact in reversed(list(context.shared["facts"].values()))
                 if fact["check"] == check and fact["run_id"] == context.run_id), {})


def resolved_selector(selector, actual):
    return {"assetId": actual["assetId"], "ip": actual["ip"], "assetType": actual.get("assetType", selector.get("assetType")),
            "physicalVirtual": actual.get("physicalVirtual", selector.get("physicalVirtual", "unknown")),
            "managementObject": selector.get("managementObject"), "hostAssetId": actual.get("hostAssetId")}


async def identity(context):
    evidence = business("evidence")
    requested, receipts = context.shared["input"], []
    try:
        matches = await evidence.locate(context, requested["asset"], receipts)
        observers = await evidence.locate(context, requested["observer"], receipts) if "observer" in requested else []
        ready = len(matches) == 1 and ("observer" not in requested or len(observers) == 1)
        if ready:
            scope(context)["asset"] = resolved_selector(requested["asset"], matches[0])
            scope(context)["observer"] = {"assetId": observers[0]["assetId"], "ip": observers[0]["ip"]} if observers else None
        info = {"ready": ready, "exact_matches": {"asset": len(matches), "observer": len(observers)},
                "candidates": {"asset": matches, "observer": observers}, "gaps": [] if ready else ["对象未能唯一核实，依赖检查未执行。"]}
        return [context.evidence("resolve", "observed" if ready else "unknown", info, receipts)]
    except evidence.ReadFailure as error:
        return [context.evidence("resolve", "failed", {"ready": False, "error": str(error), "gaps": ["身份查询未完成，依赖检查未执行。"]}, receipts)]


async def status(context):
    evidence = business("evidence")
    device, receipts = asset(context), []
    try:
        reply = evidence.payload(await context.read("master", "get_soc_asset_by_asset_id", {"assetId": device["assetId"]}, receipts))
        if not isinstance(reply, dict) or reply.get("assetId") != device["assetId"] or reply.get("ip") != device["ip"]:
            raise evidence.ReadFailure("SOC 状态回执与冻结设备不匹配")
        observations = evidence.object_rows((reply.get("stateEvidence") or {}).get("signals"))
        object_id = f'asset:{device["assetId"]}'
        receipt = receipts[-1]
        atoms = [evidence.atom(receipt, index, object_id, "soc-online", observation["supportsOnline"], observation["observedAt"], receipt["serverId"])
                 for index, observation in enumerate(observations) if observation.get("validity") == "VALID"
                 and type(observation.get("supportsOnline")) is bool and evidence.time_of(observation.get("observedAt")) is not None]
        management_atoms = [row for row in evidence.normalize_atoms(reply, receipt, object_id)
                            if row["predicate"] == "management-state" and row["value"] in ("reachable", "unreachable")]
        return [context.evidence("soc-state", "unknown", {"assetId": device["assetId"], "reported_state": reply.get("online"),
                "onlineBasis": reply.get("onlineBasis"), "stateEvidence": reply.get("stateEvidence"), "source_observations": observations,
                "source_time_evidence": observations, "atoms": atoms, "management_atoms": management_atoms,
                "gaps": ["SOC 标签、已存观测和设备本次实际响应分别核对。"]}, receipts)]
    except evidence.ReadFailure as error:
        return [context.evidence("soc-state", "failed", {"error": str(error), "gaps": ["没有可用的同设备 SOC 状态回执。"]}, receipts)]


async def alerts(context):
    receipts = []
    state, facts = await business("alerts").alerts(context, asset(context), scope(context)["time"]["query_window"], receipts)
    return [context.evidence("alerts", state, facts, receipts)]


async def management(context):
    evidence = business("evidence")
    device, time = asset(context), scope(context)["time"]
    latest = saved_check(context, "soc-state")
    refs = {ref["receipt_id"] for ref in latest.get("raw_receipt_refs", [])}
    receipts = {ident: receipt for ident, receipt in context.shared["receipts"].items() if ident in refs
                and receipt.get("operation") == "get_soc_asset_by_asset_id" and receipt.get("response_received") and not receipt.get("error")
                and receipt.get("arguments", {}).get("assetId") == device["assetId"]}
    cutoff = evidence.time_of(time["observation_requested_at"]) - timedelta(minutes=10)
    atoms = [item for item in latest.get("management_atoms", []) if not time["query_window"] and item.get("receipt_id") in receipts
             and cutoff <= evidence.time_of(item["observed_at"]) <= evidence.time_of(receipts[item["receipt_id"]]["received_at"])]
    states = {item["value"] for item in atoms}
    if len(states) != 1:
        reason = "SOC 当前管理观测互相冲突。" if states else "未取得当前真实管理观测；SOC 标签或历史记录不能替代。"
        return [context.evidence("management-observation", "unavailable", {"response_verified": False, "gaps": [reason]})]
    observed = "reachable" in states
    keep = {item["receipt_id"] for item in atoms}
    return [context.evidence("management-observation", "observed", {"assetId": device["assetId"], "response_verified": observed,
            "atoms": atoms, "observation_source": "SOC 原资产状态回执中的管理观测",
            "message": "SOC 记录该设备管理侧有响应。" if observed else "SOC 记录该设备管理侧不可达。"}, [receipts[key] for key in sorted(keep)])]


def management_verified(context):
    fact = saved_check(context, "management-observation")
    return bool(asset(context) and fact.get("assetId") == asset(context)["assetId"] and fact.get("response_verified") is True
                and fact.get("execution_point", {}).get("kind") == "SOC_READONLY" and fact.get("raw_receipt_refs"))


async def collection_capability(context):
    evidence = business("evidence")
    device, receipts = asset(context), []
    try:
        reply = evidence.payload(await context.read("master", "get_soc_asset_collection_capability", {"assetId": device["assetId"]}, receipts))
        if not isinstance(reply, dict) or reply.get("assetId") != device["assetId"] or not isinstance(reply.get("groups"), list):
            raise evidence.ReadFailure("采集能力响应身份或目录不匹配")
        return [context.evidence("collection-capability", "observed" if reply["groups"] else "unknown",
                {"assetId": device["assetId"], "collection_capability": reply, "response_verified": True,
                 "gaps": ["只核对已登记采集能力，空目录不判断硬件不适用或采集健康。"]}, receipts)]
    except evidence.ReadFailure as error:
        return [context.evidence("collection-capability", "unknown", {"error": str(error), "response_verified": True,
                "gaps": ["未核得适用性，唯一采集绑定仍可独立核对。"]}, receipts)]


async def bindings(context):
    evidence = business("evidence")
    device, receipts = asset(context), []
    try:
        reply = await context.read("ingest", "get_ingest_devices_by_asset_by_asset_id", {"assetId": device["assetId"]}, receipts)
        devices = evidence.rows(reply)
        if any(not isinstance(item, dict) or item.get("assetId") != device["assetId"] for item in devices):
            raise evidence.ReadFailure("采集设备与冻结资产关联不一致")
        candidate = devices[0].get("deviceId") if len(devices) == 1 else None
        bound = isinstance(candidate, str) and bool(candidate.strip())
        return [context.evidence("collection-binding", "observed" if bound else "unknown", {"devices": devices,
                "response_verified": True, "deviceId": candidate if bound else None,
                "gaps": [] if bound else ["无唯一采集绑定，未默选设备。"]}, receipts)]
    except evidence.ReadFailure as error:
        return [context.evidence("collection-binding", "failed", {"error": str(error), "response_verified": False}, receipts)]


def collection_bound(context):
    return management_verified(context) and bool(saved_check(context, "collection-binding").get("deviceId"))


async def read_collection(context, operation, check):
    evidence = business("evidence")
    receipts = []
    try:
        device_id = saved_check(context, "collection-binding")["deviceId"]
        reply = evidence.payload(await context.read("ingest", operation, {"deviceId": device_id}, receipts))
        return [context.evidence(check, "unknown", {"deviceId": device_id, "evidence": reply,
                "gaps": ["已有配置和状态记录不足以证明当前采集健康。"]}, receipts)]
    except evidence.ReadFailure as error:
        return [context.evidence(check, "failed", {"error": str(error), "gaps": ["独立采集读取未完成。"]}, receipts)]


def gap(check, reason):
    async def run(context):
        return [context.evidence(check, "unavailable", {"gaps": [reason]})]
    return run


async def path(context):
    evidence = business("evidence")
    device, observer, receipts = asset(context), scope(context)["observer"], []
    try:
        reply = await context.read("graph", "get_graph_path_query", {"srcIp": observer["ip"], "dstIp": device["ip"]}, receipts)
        return [context.evidence("configuration-path", "unknown", {"source": observer, "target": device, "evidence": evidence.payload(reply),
                "analysis_scope": "IP_PAIR_ONLY", "gaps": ["仅为既有配置路径，不能证明实际响应、端口或供电状态。"]}, receipts)]
    except evidence.ReadFailure as error:
        return [context.evidence("configuration-path", "failed", {"error": str(error), "gaps": ["读取路径失败不等于无路径。"]}, receipts)]


def checks():
    check = business("loop").Check
    return {"identity": check("唯一核对冻结设备及观察源", 100, lambda context: not asset(context), identity),
            "status": check("读取同设备 SOC 状态及原观测时间", 90, asset, status),
            "management": check("核对既有管理观测，缺来源不替代现场响应", 80, asset, management),
            "alerts": check("读取固定历史窗内的同设备告警", 60, lambda context: asset(context) and scope(context)["time"]["query_window"], alerts),
            "path": check("读取已有配置路径", 45, lambda context: asset(context) and scope(context).get("observer"), path),
            "capability": check("核对已有采集目录", 70, management_verified, collection_capability),
            "bindings": check("核对唯一采集设备绑定", 69, management_verified, bindings),
            "runState": check("查询采集运行记录", 54, collection_bound, lambda ctx: read_collection(ctx, "get_admin_ingest_devices_run_state", "collection-run-state")),
            "configState": check("查询采集已有配置", 53, collection_bound, lambda ctx: read_collection(ctx, "get_admin_ingest_devices_plugin_configs", "collection-config")),
            "heartbeat": check("核对原始心跳证据缺口", 52, collection_bound, gap("raw-heartbeat", "未核得原始心跳记录，现有任务状态不能代替。")),
            "synchronization": check("核对同步证据缺口", 51, collection_bound, gap("state-synchronization", "未核得源状态事件与 SOC 同步关联。"))}


def blocker(context):
    if context.shared.get("authentication_blocker"):
        return "SOC 已明确拒绝现有调用；保留原回执，不重试、不判断设备根因。"
    identity = saved_check(context, "resolve")
    return "冻结设备或观察源未能唯一核实。" if identity and identity.get("ready") is not True else None


def assess(context, facts):
    evidence = business("evidence")
    atoms = [atom for fact in facts for atom in fact["atoms"]]
    object_id = f'asset:{(asset(context) or {}).get("assetId", "unresolved")}'
    return [evidence.candidate(rule, atoms, object_id) for rule in RULES]


def report(context, terminal):
    return business("report").result("device-offline", context, terminal)


async def propose(context, options):
    available = {}
    if asset(context):
        available["status"] = ("master", "get_soc_asset_by_asset_id", {"assetId": asset(context)["assetId"]})
    observer = scope(context).get("observer")
    if observer and asset(context):
        available["path"] = ("graph", "get_graph_path_query", {"srcIp": observer["ip"], "dstIp": asset(context)["ip"]})
    return await business("loop").controlled_proposal(context, options, available)


async def run(name, value, node):
    context = business("evidence").DiagnosticRun(node, OPERATIONS)
    return await business("loop").step(context, name, value, checks(), assess, blocker, report, propose)
