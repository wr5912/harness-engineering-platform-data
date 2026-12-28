"""按冻结的 SOC 规则、计算路径和逐跳策略判定可达性。"""

import re
from itertools import product

from hep_lfx import business, current_run


def rule_types_supported(rule):
    issues = rule.get("selectorIssues")
    if issues is not None and (not isinstance(issues, list)
                               or any(not isinstance(issue, dict) or issue.get("reason") != "LAYER_NOT_FOUND" for issue in issues)):
        return False
    if rule.get("ruleType") not in ("FORBIDDEN", "REQUIRED") or rule.get("allowedPorts") not in (None, False, ""):
        return False
    port, protocol = rule.get("destPort"), rule.get("protocol")
    if port and (not re.fullmatch(r"[0-9]+", str(port)) or not 1 <= int(port) <= 65535):
        return False
    return not protocol or str(protocol).lower() in ("tcp", "udp", "icmp")


def network_tier(asset, layers):
    supplied = asset.get("networkTier")
    if supplied is not None:
        return supplied
    identity = asset.get("layerId")
    return next((layer["code"] for layer in layers or [] if identity is not None
                 and layer.get("category") == "network_tier" and str(layer.get("id")) == str(identity)), None)


def matches(asset, selector, layers):
    if not selector or selector.get("bizIds") or selector.get("scope") not in ("ASSETS", "ALL", None):
        raise ValueError("规则含当前无法解析的选择条件")
    ranges, tiers, types = (selector.get(name) for name in ("cidrs", "networkTiers", "assetTypes"))
    if not any((ranges, tiers, types)) and selector.get("scope") != "ALL":
        raise ValueError("规则没有明确的目标条件")
    if tiers and not isinstance(layers, list):
        raise ValueError("网络层目录未成功冻结，无法核对规则 networkTiers")
    helper = business("scope")
    ip = asset.get("ip")
    return ((not ranges or any(ip == item if helper.valid_ip(item) else helper.cidr_match(ip, item) for item in ranges))
            and (not tiers or network_tier(asset, layers) in tiers)
            and (not types or asset.get("assetType") in types))


def mode(value):
    if value.get("reachability"):
        return "explicit"
    snapshot = current_run.get()["shared"]
    if snapshot.get("rules_error"):
        return "rulesError"
    return "rules" if any(business("scope").enabled(rule) for rule in snapshot["rules"]) else "noRules"


def target(rule):
    rename = {"id": "ruleId", "name": "ruleName", "ruleType": "ruleType"}
    return {display: rule[key] for key, display in rename.items() if key in rule}


def explicit(value):
    pair = dict(value["reachability"])
    pair.update({"mode": pair.get("mode", "FULL"), "ruleType": "REQUIRED"})
    return {**value, "prior": [], "items": [pair]}


def rules_error(value):
    snapshot = current_run.get()["shared"]
    item = {"status": "failed", "message": "可达性规则读取失败，未核查路径", "error": snapshot["rules_error"],
            "facts": business("scope").pick(snapshot, ("rules_frozen_at",))}
    return {**value, "items": [item]}


def no_rules(_value):
    raise business("scope").reachability_gap(current_run.get()["shared"]["scope"]["ruleTypes"])


def selected_pairs(rule, sources, destinations):
    seen = set()
    fields = {**target(rule), "rule": rule, "mode": "FULL"}
    if rule.get("destPort"):
        fields["port"] = int(rule["destPort"])
    if rule.get("protocol"):
        fields["protocol"] = str(rule["protocol"]).lower()
    valid_ip = business("scope").valid_ip
    for source, destination in product(sources, destinations):
        pair = (source.get("ip"), destination.get("ip"))
        if not all(valid_ip(ip) for ip in pair):
            raise ValueError("规则目标缺少有效 IP")
        if pair[0] != pair[1] and pair not in seen:
            seen.add(pair)
            yield {**fields, "srcIp": pair[0], "dstIp": pair[1]}


def verify_rule(rule, snapshot, checks):
    if not rule_types_supported(rule):
        raise ValueError("当前证据无法解释该规则的选择条件或策略条件，未核查路径")
    if business("scope").uses_layers(rule) and snapshot.get("layers_error"):
        return {**target(rule), "status": "failed", "reasonCode": "NETWORK_LAYER_READ_FAILED", "complete": False,
                "message": "网络层目录读取失败，无法完成规则匹配，未核查路径", "error": snapshot["layers_error"],
                "facts": {"rule": rule}}
    layers = snapshot.get("layers")
    sources = [asset for asset in snapshot["assets"] if matches(asset, rule.get("sourceSelector"), layers)]
    destinations = [asset for asset in snapshot["assets"] if matches(asset, rule.get("destSelector"), layers)]
    previous = len(checks)
    checks.extend(selected_pairs(rule, sources, destinations))
    if previous == len(checks):
        facts = {"rule": rule, "sourceCount": len(sources), "destinationCount": len(destinations),
                 **business("scope").pick(snapshot, ("layers", "layers_observed_at"))}
        return {**target(rule), "status": "not_applicable", "reasonCode": "NO_MATCHING_PAIRS", "complete": True,
                "message": "本次范围无匹配对象/无适用检查对", "facts": facts}
    return None


def rules(value):
    snapshot = current_run.get()["shared"]
    prior, checks = [], []
    for rule in snapshot["rules"]:
        if not business("scope").enabled(rule):
            continue
        try:
            receipt = verify_rule(rule, snapshot, checks)
        except ValueError as error:
            receipt = {**target(rule), "status": "unknown", "message": str(error), "facts": {"rule": rule}}
        if receipt is not None:
            prior.append(receipt)
    return {**value, "prior": prior, "items": checks}


def pair_result(pair, facts, status, message):
    result = {key: value for key, value in pair.items() if key != "rule"}
    result.update({"status": status, "message": message, "facts": facts})
    if status != "normal":
        result["recommendation"] = "核对拓扑、路由与逐跳访问策略；路径计算不证明实际业务连通或已执行主动探测。"
    return result


def graph_connection():
    return current_run.get()["config"]["connections"]["graph"]


async def path(value):
    pair = value["item"]
    helper = business("scope")
    arguments = helper.pick(pair, ("srcIp", "dstIp"))
    try:
        response = await helper.read(graph_connection(), "get_reachability_path_by_ip", arguments)
        facts = {**helper.pick(pair, ("rule",)), "path_observed_at": helper.now()}
        if "data" in response:
            facts["path"] = response["data"]
        return {**value, "facts": facts}
    except Exception as error:
        return {**value, "early": pair_result(pair, {"error": str(error)}, "failed", "计算路径读取失败，未核查后续策略")}


def evidence(value):
    if value.get("early"):
        return value
    pair, facts = value["item"], value["facts"]
    route = facts.get("path")
    if not isinstance(route, dict):
        route = {}

    def conclude(status, message):
        return {**value, "early": pair_result(pair, facts, status, message)}

    valid = (route.get("reachable") is True and route.get("verdict") == "REACHABLE"
             or route.get("reachable") is False and route.get("verdict") == "UNREACHABLE")
    if not valid:
        return conclude("unknown", "路径缺少一致的可达性证据")
    if (route.get("natApplied") is True or route.get("viaSrcIp") and route["viaSrcIp"] != pair["srcIp"]
            or route.get("viaDstIp") and route["viaDstIp"] != pair["dstIp"]):
        return conclude("unknown", "路径涉及地址转换，当前接口证据不足以关联端到端策略")
    if not route["reachable"]:
        return conclude("normal" if pair["ruleType"] == "FORBIDDEN" else "abnormal", "SOC 计算路径不可达；未执行主动探测")
    return traversed_devices(value, facts, route, pair, conclude)


def traversed_devices(value, facts, route, pair, conclude):
    nodes = route["routeOnlyPath"] if isinstance(route.get("routeOnlyPath"), list) else route.get("path")
    if not isinstance(nodes, list):
        return conclude("unknown", "路径没有逐跳节点")
    names = [str(node) for node in nodes]
    if pair.get("mode") == "MUST_PASS" and any(node not in names for node in pair["via"]):
        return conclude("abnormal", "计算路径未经过指定的全部节点")
    devices = list(dict.fromkeys(node for node in names if re.fullmatch(r"[0-9]+", node)))
    if devices:
        return {**value, "devices": devices}
    if route.get("reason") == "l2_same_segment":
        return {**value, "devices": [], "policy": "permit", "facts": {**facts, "policy": {
            "status": "not_applicable", "reason": "SOC 明确为同网段二层路径，无过境设备",
        }}}
    return conclude("unknown", "计算路径可达，逐跳 ACL 证据不完整；不据此宣称业务可达")


def policy_verdict(evidence, devices):
    hops = evidence.get("hops") if isinstance(evidence, dict) else None
    if not isinstance(hops, list) or not all(isinstance(hop, dict) for hop in hops):
        return "unknown"
    ids = [str(hop.get("deviceId")) for hop in hops]
    if len(ids) != len(devices) or len(set(ids)) != len(ids) or not set(devices).issubset(ids):
        return "unknown"
    if any(hop.get("verdict") == "DENY" for hop in hops):
        return "deny"
    if all(hop.get("verdict") in ("PERMIT", "NO_TRANSIT_FILTER") for hop in hops):
        return "permit"
    return "unknown"


async def acl(value):
    helper = business("scope")
    pair = value["item"]
    arguments = {**helper.pick(pair, ("srcIp", "dstIp")), "devices": ",".join(value["devices"]),
                 **{key: pair[key] for key in ("port", "protocol") if pair.get(key)}}
    facts, policy = dict(value["facts"]), "unknown"
    try:
        response = await helper.read(graph_connection(), "get_reachability_acl_hit", arguments)
        if "data" in response:
            facts["policy"] = response["data"]
        facts["policy_observed_at"] = helper.now()
        policy = policy_verdict(response.get("data"), value["devices"])
    except Exception as error:
        facts["policy_error"] = str(error)
    return {**value, "facts": facts, "policy": policy}


def assess(value):
    if value.get("early"):
        return value["early"]
    pair, facts, policy = value["item"], value["facts"], value.get("policy", "unknown")
    if policy == "unknown":
        return pair_result(pair, facts, "unknown", "计算路径可达，逐跳 ACL 证据不完整；不据此宣称业务可达")
    forbidden = pair["ruleType"] == "FORBIDDEN"
    compliant = (policy == "permit") != forbidden
    basis = "按禁止可达规则核对" if forbidden else "按要求可达目标核对"
    verdict = "策略拒绝" if policy == "deny" else "策略允许或无过境过滤"
    missing_port = "" if pair.get("port") else "，未验证具体业务端口"
    return pair_result(pair, facts, "normal" if compliant else "abnormal", f"计算路径可达，{verdict}；{basis}{missing_port}")


def scope(value):
    return business("scope").scoped_items(value, with_rules=True)


async def prepare(value, config, _context):
    return await business("scope").prepare(value, config, with_rules=True)


def summarize(value):
    return business("summary").summarize("reachability", [*value.get("prior", []), *value["items"]], execution_status="unverified")
