"""冻结巡检范围、资产状态和已登记规则。"""

import asyncio
import ipaddress
import json
import re
from datetime import datetime, timezone

from hep_lfx import McpInvocationError, current_run, invoke


RULE_TYPES = ("REQUIRED", "FORBIDDEN")
ASSET_FIELDS = (
    "assetId", "ip", "hostname", "assetType", "hostAssetId", "deptId", "layerId", "networkTier",
    "status", "online", "onlineBasis", "lastSeenAt", "lastProbeAt", "probeState",
    "onlineWindowMinutes", "heartbeatWindowSeconds", "stateEvidence",
)
PRIVATE_TEXT = re.compile(
    r"(?i)(authorization|bearer|token|password|passwd|api[_-]?key|secret)\s*[:=]?\s*[^\s,;]+"
)


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def pick(value, fields):
    return {key: value[key] for key in fields if key in value}


def safe_error(value):
    return PRIVATE_TEXT.sub(r"\1=[已脱敏]", " ".join(str(value).split()))[:2000]


def preparation_error(code, message, **details):
    return ValueError(f'{message}；{json.dumps({"code": code, **details}, ensure_ascii=False, separators=(",", ":"))}')


def reachability_gap(rule_types):
    return preparation_error(
        "REACHABILITY_INPUT_REQUIRED", "没有适用于冻结范围和所选类型的可达性规则；须补充实际连接参数，本次未创建运行",
        missingFields=["reachability.srcIp", "reachability.dstIp"], ruleTypes=rule_types,
    )


def valid_ip(value):
    try:
        return ipaddress.ip_address(value) if isinstance(value, str) else None
    except ValueError:
        return None


def cidr_match(ip, cidr):
    address, separator, prefix = cidr.partition("/")
    if not separator or not re.fullmatch(r"[0-9]+", prefix) or not valid_ip(address):
        raise ValueError(f"CIDR 无效：{cidr}")
    try:
        network = ipaddress.ip_network(f"{address}/{int(prefix)}", strict=False)
    except ValueError as error:
        raise ValueError(f"CIDR 无效：{cidr}") from error
    candidate = valid_ip(ip)
    return candidate is not None and candidate in network


def selected_rule_types(value):
    requested = value.get("ruleTypes", RULE_TYPES)
    if not isinstance(requested, (list, tuple)) or not requested or any(item not in RULE_TYPES for item in requested):
        raise ValueError("ruleTypes 须为不重复的 REQUIRED/FORBIDDEN 列表")
    if len(set(requested)) != len(requested):
        raise ValueError("ruleTypes 须为不重复的 REQUIRED/FORBIDDEN 列表")
    return sorted(requested)


def validate_filter(scope, reachability, rule_types):
    if not scope or (scope.get("all") and len(scope) > 1):
        raise ValueError("须提供明确范围；全部资产不能与其他筛选混用")
    for ip in scope.get("ips", []):
        if not valid_ip(ip):
            raise ValueError(f"IP 无效：{ip}")
    for cidr in scope.get("cidrs", []):
        cidr_match("", cidr)
    if reachability is None:
        return
    missing = [f"reachability.{key}" for key in ("srcIp", "dstIp") if not reachability.get(key)]
    if reachability.get("mode") == "MUST_PASS" and not reachability.get("via"):
        missing.append("reachability.via")
    if missing:
        raise preparation_error("REACHABILITY_INPUT_REQUIRED", "可达性连接参数缺失，本次未创建运行", missingFields=missing)
    if not all(valid_ip(reachability.get(key)) for key in ("srcIp", "dstIp")):
        raise ValueError("可达性源、目的必须为有效 IP")
    if "REQUIRED" not in rule_types:
        raise preparation_error(
            "REACHABILITY_RULE_TYPE_CONFLICT", "显式连接检查为 REQUIRED，不能使用排除 REQUIRED 的规则筛选",
            ruleTypes=rule_types,
        )


def decode_receipt(value):
    if isinstance(value, dict):
        content = value.get("content", value.get("contents"))
        if value.get("isError"):
            details = "\n".join(item["text"] for item in content
                                if isinstance(item, dict) and isinstance(item.get("text"), str)) if isinstance(content, list) else (
                                    value.get("error") or value.get("message"))
            raise ValueError(f"上游 MCP 工具执行失败：{safe_error(details or 'MCP 工具返回错误，但没有提供错误详情')}")
        if value.get("structuredContent") is not None:
            value = value["structuredContent"]
        elif isinstance(content, list):
            text = "\n".join(item["text"] for item in content
                             if isinstance(item, dict) and isinstance(item.get("text"), str))
            try:
                value = json.loads(text)
            except ValueError as error:
                raise ValueError("上游返回了文本，但无法解析为结构化数据；请核对工具回执格式") from error
    if isinstance(value, dict) and ("code" not in value or type(value["code"]) is int and value["code"] in (0, 200)):
        return value
    code = value.get("code") if isinstance(value, dict) else None
    raise ValueError(f"上游业务响应未通过：业务码={code if code is not None else 'invalid-response'}；上游HTTP状态未提供")


async def fetch_read(connection, operation, arguments):
    asset_id = arguments.get("assetId")
    identity = f" assetId={asset_id}" if type(asset_id) is int else ""
    for attempt in range(2):
        try:
            return decode_receipt(await invoke(connection, operation, arguments))
        except Exception as error:
            text = read_error(error)
            if attempt or not re.search(r"ECONNRESET|ETIMEDOUT|fetch failed", text):
                raise ValueError(f"{connection}/{operation}{identity}：{text}") from error


def read_error(error):
    text = safe_error(error)
    if not isinstance(error, McpInvocationError):
        return text
    fields = (("阶段", error.stage), ("MCP调度状态", error.status), ("上游HTTP状态", error.http_status),
              ("错误码", error.code), ("传输阶段", error.transport_stage), ("传输错误码", error.transport_code))
    return "；".join([text, *(f"{label}={value}" for label, value in fields if value is not None)])


async def read(connection, operation, arguments):
    cache = current_run.get().setdefault("business_state", {}).setdefault("inspection_reads", {})
    key = (connection, operation, json.dumps(arguments, ensure_ascii=False, sort_keys=True))
    if key not in cache:
        cache[key] = asyncio.create_task(fetch_read(connection, operation, arguments))
    return await cache[key]


def rows(value):
    options = [value.get("rows")]
    data = value.get("data")
    if isinstance(data, dict):
        options.extend(data.get(key) for key in ("rows", "records", "list"))
    options.append(data)
    result = next((option for option in options if option is not None), None)
    if not isinstance(result, list):
        raise ValueError("上游响应缺少列表，不能作为空结果")
    return result


def read_total(reply, expected):
    total = reply.get("total")
    if total is None and isinstance(reply.get("data"), dict):
        total = reply["data"].get("total")
    if type(total) is not int or total < 0 or (expected is not None and expected != total):
        raise ValueError("资产分页总数缺失或运行期间变化，请重新提交")
    return total


def add_page(assets, page):
    for asset in page:
        identity = asset.get("assetId") if isinstance(asset, dict) else None
        if type(identity) is not int or identity <= 0:
            raise ValueError("资产记录缺少稳定 ID")
        assets[identity] = asset


async def list_assets(connection, dept_id):
    assets, expected, page_number = {}, None, 1
    while True:
        arguments = {"pageNum": page_number, "pageSize": 200, "includeUnits": True}
        if dept_id is not None:
            arguments["deptId"] = dept_id
        reply = await read(connection, "list_soc_asset", arguments)
        expected = read_total(reply, expected)
        previous = len(assets)
        add_page(assets, rows(reply))
        if len(assets) > expected:
            raise ValueError("资产分页结果超过声明总数，请重新提交")
        if len(assets) == expected:
            return list(assets.values())
        if len(assets) == previous:
            raise ValueError("资产分页未完整返回，未创建运行")
        page_number += 1


async def load_asset(connection, asset_id):
    reply = await read(connection, "get_soc_asset_by_asset_id", {"assetId": asset_id})
    asset = reply.get("data")
    if not isinstance(asset, dict) or type(asset.get("assetId")) is not int or asset["assetId"] != asset_id:
        raise ValueError("指定资产不存在或返回身份不一致；请核对 ID，本次未创建运行")
    return asset


async def inventory(connection, scope):
    if scope.get("assetIds") and "deptIds" not in scope:
        return await asyncio.gather(*(load_asset(connection, asset_id) for asset_id in scope["assetIds"]))
    assets = []
    for dept_id in scope.get("deptIds", [None]):
        assets.extend(await list_assets(connection, dept_id))
    return assets


def matches_scope(asset, scope):
    fields = (
        ("assetIds", asset.get("assetId")), ("ips", asset.get("ip")), ("assetTypes", asset.get("assetType")),
        ("layerIds", str(asset.get("layerId"))), ("networkTiers", asset.get("networkTier")),
    )
    return (all(name not in scope or value in scope[name] for name, value in fields)
            and ("cidrs" not in scope or any(cidr_match(asset.get("ip"), cidr) for cidr in scope["cidrs"])))


def select_assets(loaded, scope):
    unique = {asset["assetId"]: asset for asset in loaded}
    selected = sorted((asset for asset in unique.values() if matches_scope(asset, scope)), key=lambda asset: asset["assetId"])
    if not selected:
        raise ValueError("所选范围没有资产；请核对范围，本次未创建运行")
    if any(asset_id not in unique for asset_id in scope.get("assetIds", [])):
        raise ValueError("部分指定资产不存在或不在部门范围内；请核对 ID")
    ips = {asset.get("ip") for asset in unique.values()}
    if any(ip not in ips for ip in scope.get("ips", [])):
        raise ValueError("部分指定 IP 没有对应资产；请核对 IP")
    check_ambiguities(selected, scope)
    return [pick(asset, ASSET_FIELDS) for asset in selected]


def check_ambiguities(assets, scope):
    if scope.get("assetIds"):
        return
    ambiguities = []
    for ip in scope.get("ips", []):
        candidates = [pick(asset, ASSET_FIELDS) for asset in assets if asset.get("ip") == ip]
        if len(candidates) > 1:
            ambiguities.append({"ip": ip, "candidates": candidates})
    if ambiguities:
        raise preparation_error(
            "AMBIGUOUS_ASSET_IP", "IP 对应多个真实资产，请使用 assetIds 或其他范围条件消歧，本次未创建运行",
            ambiguities=ambiguities,
        )


async def read_rules(connection):
    try:
        rules = rows(await read(connection, "get_graph_compliance_rules", {}))
        if any(not isinstance(rule, dict) for rule in rules):
            raise ValueError("规则列表包含无效记录，不能作为零规则")
        return rules, None
    except Exception as error:
        return [], str(error)


async def freeze_layers(connection):
    try:
        directory = rows(await read(connection, "list_soc_layer", {}))
        if any(not valid_layer(layer) for layer in directory):
            raise ValueError("网络层目录记录缺少 id/code/category，不能作为完整映射")
        return {"layers": [pick(layer, ("id", "code", "category")) for layer in directory], "layers_observed_at": now()}
    except Exception as error:
        return {"layers_error": str(error)}


def valid_layer(layer):
    return (isinstance(layer, dict) and layer.get("id") is not None
            and isinstance(layer.get("code"), str) and isinstance(layer.get("category"), str))


def enabled(rule):
    return rule.get("enabled") is True or type(rule.get("enabled")) is int and rule["enabled"] == 1


def uses_layers(rule):
    return any((rule.get(key) or {}).get("networkTiers") for key in ("sourceSelector", "destSelector"))


async def freeze_rules(value, snapshot, connection):
    incoming, error = await read_rules(connection)
    types = snapshot["scope"]["ruleTypes"]
    rules = [rule for rule in incoming
             if rule.get("ruleType") in types or ("ruleTypes" not in value and rule.get("ruleType") not in RULE_TYPES)]
    active = [rule for rule in rules if enabled(rule)]
    if not error and not active:
        raise reachability_gap(types)
    layers = await freeze_layers(snapshot["connection"]) if not error and any(uses_layers(rule) for rule in active) else {}
    return {**snapshot, "rules": rules, "rules_frozen_at": now(), "graphConnection": connection,
            **({"rules_error": error} if error else {}), **layers}


async def prepare(value, config, *, with_rules=False):
    scope = value.get("scope")
    types = selected_rule_types(value)
    validate_filter(scope, value.get("reachability"), types)
    connections = config.get("connections") or {}
    master = connections.get("master")
    if not master:
        raise ValueError("未绑定资产连接")
    assets = select_assets(await inventory(master, scope), scope)
    snapshot = {"connection": master, "assets": assets, "scope": {
        "requested": scope, "frozen_at": now(), "count": len(assets), "assetIds": [asset["assetId"] for asset in assets],
        "ruleTypes": types,
    }}
    if with_rules and value.get("reachability") is None:
        return await freeze_rules(value, snapshot, connections.get("graph"))
    return snapshot


def scoped_items(value, *, with_rules=False):
    run = current_run.get()
    snapshot = run["shared"]
    config = run["config"].get("connections") or {}
    if (snapshot.get("connection") != config.get("master")
            or snapshot.get("scope", {}).get("requested") != value.get("scope")
            or snapshot.get("scope", {}).get("ruleTypes") != selected_rule_types(value)):
        raise ValueError("运行快照与范围、规则或连接不一致；保留原范围，本次不重新准备")
    if with_rules and value.get("reachability") is None:
        if not isinstance(snapshot.get("rules"), list) or snapshot.get("graphConnection") != config.get("graph"):
            raise ValueError("运行快照与范围、规则或连接不一致；保留原范围，本次不重新准备")
    return {**value, "items": snapshot["assets"]}
