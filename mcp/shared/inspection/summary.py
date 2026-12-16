"""按冻结证据输出巡检结论和执行完成性。"""

from hep_lfx import business, current_run


STATUSES = ("normal", "abnormal", "unknown", "not_applicable", "failed")
STATUS_EVIDENCE = ("online", "onlineBasis", "lastSeenAt", "lastProbeAt", "probeState", "stateEvidence")
STATUS_LABELS = {
    "online": ("normal", "在线"),
    "offline": ("abnormal", "离线"),
    "unknown": ("unknown", "SOC未采集到状态数据"),
}


def classify_status(asset):
    online = asset.get("online")
    status, message = STATUS_LABELS.get(str(online), ("unknown", "SOC未返回有效状态字段"))
    result = {"status": status, "message": message, "facts": business("scope").pick(asset, STATUS_EVIDENCE)}
    if online == "offline":
        result["recommendation"] = "核实设备离线情况；尚未执行处置。"
    return result


def completion(kind, item):
    reason = item.get("reasonCode")
    unknown_status = kind == "status" and (item.get("facts") or {}).get("online") == "unknown"
    business_complete = (unknown_status or kind == "baseline" and reason in ("NO_TEMPLATE", "NO_DATA")
                         or kind == "reachability" and reason == "NO_MATCHING_PAIRS")
    status = item.get("status")
    if status == "unknown" and unknown_status and reason is None:
        reason = "SOC_STATUS_NOT_COLLECTED"
    classified = status in ("normal", "abnormal", "not_applicable") or status == "unknown" and business_complete
    return {**item, **({"reasonCode": reason} if reason else {}),
            "complete": item.get("complete") is not False and not item.get("error") and classified}


def summarize(kind, items, execution_status="completed"):
    run = current_run.get()
    shared = run["shared"]
    fingerprints = shared.get("connection_fingerprints", {})
    source = {"connections": [{"connectionId": identity} for identity in fingerprints], "connection_fingerprints": fingerprints}
    if shared.get("graphConnection"):
        source["graphConnection"] = shared["graphConnection"]
    items = [completion(kind, item) for item in items]
    complete = (bool(items) or kind in ("routine", "deep")) and all(item["complete"] for item in items)
    result = {"kind": kind, "generated_at": business("scope").now(), "execution_status": execution_status,
              "source": source, "scope": shared["scope"], "complete": complete,
              "status": "completed" if complete else "incomplete", "items": items,
              "counts": {status: sum(item.get("status") == status for item in items) for status in STATUSES}}
    if "run_id" in run:
        result["run_id"] = run["run_id"]
    return result


def asset_item(asset, result):
    scope = business("scope")
    return {**scope.pick(asset, ("assetId", "hostAssetId", "ip", "hostname")), "observed_at": scope.now(), **result}


def check_complete(check):
    if not check or check.get("status") != "completed" or check.get("complete") is False or check.get("error"):
        return False
    items = check.get("items")
    if isinstance(items, list) and not all(completion(check.get("kind"), item)["complete"] for item in items):
        return False
    return all(check_complete(child) for child in (check.get("checks") or {}).values())


def summarize_checks(kind, checks):
    result = summarize(kind, [])
    del result["items"], result["counts"]
    complete = all(check_complete(check) for check in checks.values())
    connections = (current_run.get()["config"].get("connections") or {}).values()
    return {**result, "source": {"connections": [{"connectionId": identity} for identity in dict.fromkeys(connections)]},
            "complete": complete, "status": "completed" if complete else "incomplete", "checks": checks}
