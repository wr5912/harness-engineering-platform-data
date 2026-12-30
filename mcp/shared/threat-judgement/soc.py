"""核对固定的 SOC 目录、入参和业务回执。"""

import asyncio
import json
import re

from hep_lfx import McpInvocationError, current_run, invoke, progress, source_catalog


CLAIM = "create_incident_judgement_claim"
UPDATE = "update_incident_judgement_result"
FAIL = "create_correlate_incident_judgement_fail"
PENDING = "get_correlate_incident_judge_pending"
PENDING_PAGE = {"pageNum": 1, "pageSize": 5, "previewPriority": False}
SCHEMA_TYPES = {dict: "object", str: "string", int: "integer", bool: "boolean"}
TERMINAL_FIELDS = {"judgementId": str, "body": dict}
# 事件检索 POST 只查询已存在的行为记录。
BINDINGS = (
    ("correlate", "POST", CLAIM, "/correlate/incident/{incidentId}/judgement/claim", {"incidentId": str}),
    ("correlate", "PUT", UPDATE, "/correlate/incident/judgement/{judgementId}/result", TERMINAL_FIELDS),
    ("correlate", "POST", FAIL, "/correlate/incident/judgement/{judgementId}/fail", TERMINAL_FIELDS),
    ("correlate", "GET", PENDING, "/correlate/incident/judge/pending", {key: type(value) for key, value in PENDING_PAGE.items()}),
    ("correlate", "GET", "get_correlate_incident_by_incident_id", "/correlate/incident/{incidentId}", None),
    ("correlate", "GET", "get_correlate_reasoning_rules_by_rule_id", "/correlate/reasoning/rules/{ruleId}", None),
    ("correlate", "GET", "get_correlate_threat_intel", None, None),
    ("correlate", "GET", "get_correlate_intel_check", None, None),
    ("detect", "GET", "get_detect_alert_by_alert_id", "/detect/alert/{alertId}", None),
    ("detect", "GET", "list_detect_whitelist", "/detect/whitelist/list", None),
    ("event", "POST", "search_event", "/event/search", {"body": dict}),
    ("master", "GET", "get_soc_asset_by_asset_id", "/soc/asset/{assetId}", None),
    ("master", "GET", "get_soc_asset_importance", "/soc/asset/{assetId}/importance", None),
    ("master", "GET", "get_soc_asset_biz_systems", "/soc/asset/{assetId}/biz-systems", None),
    ("ingest", "GET", "get_ingest_devices_by_asset_by_asset_id", "/admin/ingest/devices/by-asset/{assetId}", None),
    ("graph", "GET", "get_graph_enrich_topology_by_asset_id", "/graph/enrich/topology/{assetId}", None),
    ("graph", "GET", "get_graph_identity_asset_accounts", "/graph/identity/asset/{assetId}/accounts", None),
    ("graph", "GET", "get_graph_lm_login_sequence", None, None),
    ("graph", "GET", "get_graph_flow_host_pair_ports", None, None),
)
BY_TOOL = {f"ai_soc_{binding[0]}__{binding[2]}": binding for binding in BINDINGS}
ALIASES = tuple(dict.fromkeys(binding[0] for binding in BINDINGS))
ASSET_OPERATIONS = {name: alias for alias, method, name, path, _fields in BINDINGS if method == "GET" and path and "{assetId}" in path}
HTTP_META = "io.deepseek.dsh/openapi-response"
TIMEOUT = 120
REFUSALS = (400, 401, 403, 404, 409, 422)


def object_value(value):
    return value if isinstance(value, dict) else {}


def code(value):
    return int(value) if type(value) in (int, str) and re.fullmatch(r"[1-5][0-9]{2}", str(value)) else None


def error_type(status, write):
    if status in REFUSALS:
        return "SocRejected"
    if status in (408, 504):
        return "SocWriteTimeout" if write else "SocReadTimeout"
    if status in (429, 500, 502, 503):
        return "SocWriteUnavailable" if write else "SocReadUnavailable"
    return None


def unknown():
    return {"status": "error", "status_code": None, "error_type": "SocReceiptUnknown"}


def truncated(write):
    return unknown() if write else {**unknown(), "error_type": "SocReadTruncated"}


def error_receipt(status, body, write):
    msg = body.get("msg", body.get("message"))
    if status == 503 and msg == "API Key 认证服务暂不可用":
        return {"status": "error", "status_code": status, "error_type": "SocAuthServiceUnavailable"}
    label = error_type(status, write)
    if label is None:
        return unknown()
    if label != "SocRejected":
        return {"status": "error", "status_code": status, "error_type": label}
    result = {"code": status}
    if isinstance(msg, str) and re.search(r"COVERED|不可领取", msg, re.IGNORECASE):
        time = re.search(r"最早可领取时间\s*[=:：]\s*([0-9-]{10}T[0-9:]{5})", msg)
        result["msg"] = "不可领取" + (f"；最早可领取时间：{time[1]}" if time else "")
    return {"status": "error", "status_code": status, "result": result}


def payload(reply):
    if "structuredContent" in reply:
        return reply["structuredContent"]
    if isinstance(reply.get("contents"), list):
        contents = reply["contents"]
        if len(contents) != 1:
            raise ValueError("未取得清晰上游回执")
        return json.loads(object_value(contents[0]).get("text"))
    if isinstance(reply.get("content"), list):
        text = next((row.get("text") for row in reply["content"] if object_value(row).get("type") == "text"), None)
        return json.loads(text)
    return reply


def incomplete(value):
    value = object_value(value)
    return bool(value.get("_truncated") or value.get("truncated") or value.get("complete") is False)


def envelope(reply, write=False, operation=None):
    if not isinstance(reply, dict):
        return unknown()
    if reply.get("_truncated") is True:
        return truncated(write)
    raw_status = object_value(object_value(reply.get("_meta")).get(HTTP_META)).get("status")
    transport = code(raw_status)
    if (reply.get("isError") or raw_status is not None) and transport is None:
        return unknown()
    try:
        value = payload(reply)
    except (TypeError, ValueError):
        return unknown()
    body = object_value(value)
    data = object_value(body.get("data"))
    if body.get("_truncated") is True or data.get("_truncated") is True:
        return truncated(write)
    business_code = code(body.get("code"))
    if operation in (PENDING, CLAIM):
        parts = [row for key in ("contents", "content") if isinstance(reply.get(key), list) for row in reply[key]]
        if any(incomplete(part) for part in (reply, body, data, *parts)):
            return truncated(write)
        if operation == CLAIM and len(parts) > 1:
            return unknown()
        if operation == CLAIM and business_code == 409 and (
                body.get("ok") is True or body.get("success") is True or "judgementId" in body or "judgementId" in data):
            return unknown()
    if transport is not None and not 200 <= transport < 300:
        if business_code == 200 or (transport == 409 and business_code != 409):
            return unknown()
        return error_receipt(transport, body, write)
    if reply.get("isError"):
        return unknown()
    if business_code is not None and business_code != 200:
        return error_receipt(business_code, body, write)
    success = {"status": "success", "status_code": 200, "result": value}
    if not write:
        return success if business_code == 200 or "code" not in body else unknown()
    return success if business_code == 200 and body.get("ok") is not False and body.get("success") is not False and not body.get("error") else unknown()


def request(alias, name, args):
    resource = f"ai_soc_{alias}"
    return {"resource": resource, "tool": f"{resource}__{name}", "args": args}


def connection(config, alias):
    bound = (config.get("connections") or {}).get(alias)
    if bound != f"ai-soc-{alias}":
        raise ValueError(f"未绑定已登记的研判来源：{alias}")
    return bound


def permitted(entry, binding):
    _alias, method, name, path, fields = binding
    operation = object_value(entry.get("httpOperation"))
    if entry.get("name") != name or operation.get("method") != method or path and operation.get("path") != path:
        return False
    schema = object_value(entry.get("inputSchema"))
    if schema.get("type") != "object":
        return False
    if fields is None:
        return True
    properties = object_value(schema.get("properties"))
    required = schema.get("required", [])
    if (not isinstance(required, list) or not all(isinstance(key, str) and key in fields for key in required)
            or not all(object_value(properties.get(key)).get("type") == SCHEMA_TYPES[expected] for key, expected in fields.items())):
        return False
    if name == PENDING:
        return True
    if name in (UPDATE, FAIL):
        provided = ({"runId", "route", "llmInvoked", "verdict", "validationStatus", "summary", "reportHtml",
                     "resultJson", "schemaVersion", "agentName"} if name == UPDATE
                    else {"runId", "errorType", "error", "resultJson", "agentName"})
        needed = properties["body"].get("required", [])
        return (not entry.get("uri") and not entry.get("uriTemplate") and isinstance(needed, list)
                and all(isinstance(key, str) and key in provided for key in needed))
    return (not entry.get("uri") and not entry.get("uriTemplate") and set(properties) == set(fields)
            and len(required) == len(fields) and set(required) == set(fields))


async def prepare(value, config, context):
    allow, fingerprints = [], {}
    expected = context["connection_fingerprints"]
    submit = "outcome" in value
    for alias in ALIASES:
        source = connection(config, alias)
        if not expected.get(source):
            raise ValueError(f"缺少已登记的研判来源指纹：{alias}")
        bindings = [binding for binding in BINDINGS
                    if binding[0] == alias and (binding[2] in (UPDATE, FAIL)) == submit
                    and (binding[2] != PENDING or value.get("next_pending") is True)]
        fingerprints[source] = expected[source]
        if not bindings:
            continue
        spec = await source_catalog(source, [binding[2] for binding in bindings])
        for binding in bindings:
            name, fields = binding[2], binding[4]
            rows = [entry for entry in spec if object_value(entry).get("name") == name]
            if name == PENDING:
                # OpenAPI 将带查询参数的 GET 同时发布为工具和资源模板，执行优先使用工具。
                rows = [entry for entry in rows if not (entry.get("uri") or entry.get("uriTemplate"))]
            if not rows or (fields and len(rows) != 1) or not all(permitted(entry, binding) for entry in rows):
                raise ValueError(f"不可核实当前研判操作：{name}；未认领事件")
            allow.append(name)
    return {"fingerprints": fingerprints, "allow": allow}


def fixed_operation(value, incident):
    binding = BY_TOOL.get(value.get("tool"))
    args = value.get("args")
    if binding is None or value.get("resource") != f"ai_soc_{binding[0]}" or not isinstance(args, dict):
        raise ValueError("操作不属于本研判流程")
    alias, method, name, _path, fields = binding
    if name == PENDING and args != PENDING_PAGE:
        raise ValueError("待研判列表参数与固定合同不一致")
    if fields and (args.keys() != fields.keys() or not all(type(args[key]) is expected for key, expected in fields.items())):
        raise ValueError("研判请求的路径参数或正文与固定合同不一致")
    judgement = incident.get("judgement_id")
    if "incidentId" in args and args["incidentId"] != incident["incident_id"]:
        raise ValueError("事件身份与本次运行不一致")
    if "judgementId" in args and (not judgement or args["judgementId"] != judgement):
        raise ValueError("研判身份与本次运行不一致")
    write = method != "GET" and alias != "event"
    if write and ("incidentId" not in args if name == CLAIM else not judgement or "judgementId" not in args):
        raise ValueError("缺少固定写入身份")
    return alias, name, args, write


def snapshot_identity(incident):
    return {key: incident[key] for key in ("run_id", "incident_id", "judgement_id", "claim_status") if key in incident}


async def permit_phase(incident, name, args, write, node):
    phase = incident["phase"]
    judgement = incident.get("judgement_id")
    if not write:
        if name == PENDING and phase == "select" and not judgement:
            return
        if name != PENDING and judgement and phase in ("basic", "enrich"):
            return
        raise ValueError("认领未确认或不处于本案取证阶段")
    if name == CLAIM:
        if phase != "claim" or judgement:
            raise ValueError("仅可认领一次")
    elif phase != "write" or args["body"].get("runId") != incident["run_id"]:
        raise ValueError("终态请求不属于本次研判")
    if phase in incident["writes"]:
        raise ValueError("本阶段已调度写入；仅允许回查")
    incident["writes"].add(phase)
    await progress(node, status="running", incident_id=incident["incident_id"],
                   result={**snapshot_identity(incident), "stage": phase, "dispatched_operation": name})


def invocation_failure(error, write):
    if error.stage != "invocation":
        raise error
    if error.transport_stage == "operation":
        if error.transport_code in ("ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"):
            return "SocTransportTimeout", None
        if error.transport_code in ("ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH"):
            return "SocUnreachable", None
        if error.transport_code in ("ECONNRESET", "UND_ERR_SOCKET"):
            return "SocConnectionInterrupted", None
    status = error.http_status if error.http_status is not None else error.status
    label = error_type(status, write)
    if label is None or (label == "SocRejected" and status not in (401, 403, 404)):
        raise error
    return label, status


async def dependency(value, incident, node):
    run = current_run.get()
    alias, name, args, write = fixed_operation(value, incident)
    source = connection(run["config"], alias)
    shared = run["shared"]
    if name not in shared["allow"] or not shared["fingerprints"].get(source):
        raise ValueError("研判操作合同或连接发生变化")
    await permit_phase(incident, name, args, write, node)
    try:
        reply = envelope(await asyncio.wait_for(invoke(source, name, args, timeout_ms=(TIMEOUT + 5) * 1000), timeout=TIMEOUT),
                         write, name)
    except asyncio.TimeoutError:
        reply = {"status": "error", "error_type": "SocWriteTimeout" if write else "SocReadTimeout", "status_code": 408}
    except McpInvocationError as error:
        label, status = invocation_failure(error, write)
        reply = {"status": "error", "status_code": status, "error_type": label, "source": source, "operation": name}
        if label == "SocRejected":
            reply["result"] = {"code": status}
    if not write and reply["status"] == "error":
        incident.setdefault("read_failures", {})[name] = {"operation": name, "source": source,
                                                         "error_type": reply.get("error_type", "SocRejected"),
                                                         "status_code": reply.get("status_code")}
    return reply


def failure_reason(label=None, status=None):
    reasons = {400: "SOC 拒绝了请求参数", 401: "SOC 身份认证未通过", 403: "SOC 调用账号缺少权限",
               404: "SOC 未找到请求的事件或记录", 408: "SOC 处理请求超时", 409: "SOC 当前记录状态冲突",
               422: "SOC 业务参数校验未通过", 429: "SOC 限制了请求频率", 500: "SOC 服务内部错误",
               502: "SOC 网关未收到有效上游响应", 503: "SOC 上游服务暂不可用", 504: "SOC 网关等待上游响应超时"}
    errors = {"SocTransportTimeout": "连接 SOC 或读取响应时，传输层超时", "SocUnreachable": "无法建立到 SOC 的连接",
              "SocConnectionInterrupted": "与 SOC 的连接在收到完整回执前中断",
              "SocReadTimeout": f"等待 SOC 应答超过单次 {TIMEOUT} 秒", "SocWriteTimeout": f"等待 SOC 应答超过单次 {TIMEOUT} 秒",
              "SocReadTruncated": "SOC 返回的数据超过响应上限，未能核实完整结果", "RuntimeError": "研判编排未能取得可核实的写入回执"}
    reason = ("SOC API Key 认证服务暂不可用" if label == "SocAuthServiceUnavailable" and status == 503
              else reasons.get(status) or errors.get(label) or "未收到可核实的 SOC 应答")
    return f"{reason}（错误码 {status}）" if status else reason
