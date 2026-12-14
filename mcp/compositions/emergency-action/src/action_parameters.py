"""核对当前动作目录、执行设备和本次办理范围。"""

import asyncio
import re

from hep_lfx import business


def device_id(item):
    candidate = next((item.get(key) for key in ("deviceId", "value", "id") if item.get(key) is not None), None)
    return str(candidate) if candidate is not None and candidate != "" else None


def selected_device(item):
    return {"deviceId": device_id(item), "hostname": item.get("hostname") or item.get("hostName") or item.get("name")
            or item.get("deviceName"), "ip": item.get("ip") or item.get("address"), "assetId": item.get("assetId"),
            "modelId": item.get("modelId")}


def selection(value, kind, candidates, **details):
    return {**value, "status": "NEEDS_SELECTION", "stage": f"awaiting-{kind}-selection", "proceed": False,
            "selection": {"kind": kind, "candidates": candidates, **details},
            "message": "存在多个合格候选，请用户选择后重新提交相同动作。"}


async def discover(value):
    upstream = business("action_receipts")
    definitions, candidates = await asyncio.gather(
        upstream.rows("response", "get_resp_action_defs", {}),
        upstream.rows("response", "get_resp_actions_target_candidates", {"actionKey": value["actionKey"]}),
    )
    actions = [row for row in definitions if row.get("actionKey") == value["actionKey"] and row.get("enabled") is not False]
    if len(actions) != 1:
        raise ValueError("当前动作目录无唯一可用动作")
    target_fields = ("deviceId", "value", "id", "ip", "hostname", "assetId")
    requested = value["deviceId"]
    matches = [row for row in candidates if requested in (str(row[key]) for key in target_fields if key in row and row[key] is not None)]
    if not matches:
        raise ValueError("目标不属于此动作的合格执行点")
    if len(matches) > 1:
        return selection(value, "device", [selected_device(row) for row in matches], requested=requested)
    target = matches[0]
    if not device_id(target):
        raise ValueError("候选执行点缺少可用 deviceId")
    return {**value, "deviceId": device_id(target), "action": actions[0], "target": target, "params": {**value["params"]}}


def agent_id(row):
    return row.get("agentId", row.get("id"))


async def choose_agent(value):
    agents = await business("action_receipts").rows("response", "get_resp_actions_device_agents", {"deviceId": value["deviceId"]})
    agents = [row for row in agents if agent_id(row) is not None and str(agent_id(row))]
    requested = value.get("agentId")
    candidates = agents if not requested else [row for row in agents if str(agent_id(row)) == requested]
    if not candidates:
        raise ValueError("指定的 agentId 不属于该 EDR 设备" if requested else "该 EDR 设备没有可用的 agentId")
    if len(candidates) != 1:
        suggested = [{"agentId": str(agent_id(row)), "hostname": row.get("hostname") or row.get("hostName") or row.get("name"),
                      "ip": row.get("ip") or row.get("address"), "os": row.get("os")} for row in candidates]
        return selection(value, "agent", suggested, deviceId=value["deviceId"])
    return {**value, "agentId": str(agent_id(candidates[0])), "agent": candidates[0]}


def renamed(params, old, new):
    if old in params:
        params.setdefault(new, params.pop(old))


def network_rule(params, key):
    renamed(params, "ip", "src_ip")
    renamed(params, "ruleName", "rule_name")
    if key == "block-ip" and not params.get("rule_name") and params.get("src_ip"):
        suffix = re.sub(r"[^A-Za-z0-9]+", "-", str(params["src_ip"])).strip("-")[:48]
        params["rule_name"] = f"AUTO-BLOCK-{suffix or 'SOURCE'}"
    if key == "unblock-ip" and not params.get("rule_name"):
        raise ValueError("解封必须关联原封禁回执中的规则标识；当前动作合同不支持仅按源IP安全定位规则")


def template_id(item):
    return item.get("value") or item.get("id") or item.get("uuid") or item.get("profileId")


async def read_template(device, profile):
    templates = await business("action_receipts").rows("ingest", "get_admin_ingest_devices_scan_templates", {"deviceId": device})
    matches = [row for row in templates if template_id(row) and
               (template_id(row) == profile if profile else (row.get("label") or row.get("name") or row.get("title")) == "Basic Network Scan")]
    if len(matches) != 1:
        raise ValueError("当前扫描模板不能唯一匹配，请指定当前模板 ID")
    return matches[0]


KINDS = {"array": (list,), "object": (dict,), "string": (str,), "boolean": (bool,), "number": (int, float), "integer": (int,)}


def validate(schema, params):
    schema = schema if isinstance(schema, dict) else {}
    required = [f"缺少 {key}" for key in schema.get("required", []) if key not in params or params[key] == ""]
    issues = []
    for key, rule in schema.get("properties", {}).items():
        if key not in params:
            continue
        value = params[key]
        allowed_types = KINDS.get(rule.get("type"))
        if allowed_types and type(value) not in allowed_types:
            issues.append(f"{key} 类型不符")
        if isinstance(rule.get("enum"), list) and not any(type(value) is type(choice) and value == choice for choice in rule["enum"]):
            issues.append(f"{key} 不在当前枚举中")
        if type(value) in (int, float) and not rule.get("minimum", -float("inf")) <= value <= rule.get("maximum", float("inf")):
            issues.append(f"{key} 超出允许范围")
    if required or issues:
        raise ValueError("；".join(required + issues))


async def parameters(value):
    if value.get("status") == "NEEDS_SELECTION":
        return value
    key, mode, params = value["actionKey"], value["stop"], {**value["params"]}
    if key in ("block-ip", "unblock-ip"):
        network_rule(params, key)
    if mode == "create-task" and key != "trigger-scan":
        raise ValueError("仅扫描动作支持仅创建任务的请求")
    if key.startswith("host-"):
        value = await choose_agent(value)
        if value.get("status") == "NEEDS_SELECTION":
            return value
    elif value.get("agentId"):
        raise ValueError("此动作不能携带 agentId")
    if key == "trigger-scan":
        template = await read_template(value["deviceId"], params.get("profileId"))
        value = {**value, "template": template}
        params["profileId"] = template_id(template)
    if {"agentId", "dispatchId"}.intersection(params):
        raise ValueError("params 不能包含路由字段")
    validate(value["action"].get("inputSchema"), params)
    return {**value, "params": params, "stage": "prepared", "proceed": mode != "prepare"}
