"""保留应急动作准备、预览和原请求的核对入口。"""

from hashlib import sha256
import json
import re

from hep_lfx import business, current_run, once, progress


CONTAINMENT = {"block-ip", "unblock-ip", "host-block-ip", "host-unblock-ip", "host-lock-screen", "host-unlock-screen"}


def prepare(_value, _config, _context):
    return {}


def stop(value, stage, message, **facts):
    return {**value, "stage": stage, "proceed": False, "message": message, **facts}


async def preview(value):
    receipts = business("action_receipts")
    definition = value["action"].get("execConfig") or {}
    body = {"deviceId": value["deviceId"], "axis": "action", "actionKey": value["actionKey"],
            **{key: definition[key] for key in ("configKind", "capability", "operation") if key in definition},
            "payload": {**(definition.get("extraPayload") or {}), **value["params"]}}
    try:
        receipt = receipts.data(await receipts.request("ingest", "preview_internal_ingest_dispatch", {"body": body}, read=True))
        if not isinstance(receipt, dict):
            raise ValueError("预览回执缺少可核对的对象")
    except (ValueError, RuntimeError) as error:
        return stop(value, "preview-blocked", receipts.safe_detail(error))
    check = receipt.get("precheck") or {}
    ready = (receipt.get("success") is True and receipt.get("online") is True and check.get("blocked") is not True
             and check.get("status") != "CONFLICT" and check.get("changeIntroducesHard") is not True)
    executable = value["stop"] == "execute" and ready
    if executable and value["actionKey"] not in CONTAINMENT:
        return stop({**value, "preview": receipt}, "blocked", "当前候选需先核对这个动作的安全执行合同", capabilityGap="response-action-execution")
    return {**value, "preview": receipt, "stage": "previewed", "proceed": executable}


async def create_task(value):
    return stop(value, "blocked", "当前 AISOC 动作合同未提供扫描任务仅创建、不启动的独立入口；未调用执行接口，未创建任务",
                capabilityGap="scan-create-without-start")


async def execute(value, node_id):
    run = current_run.get()
    if not run.get("session_scoped") or not value.get("proceed") or value["actionKey"] not in CONTAINMENT:
        return stop(value, "blocked", "当前会话未取得该处置动作的执行条件")
    request_id = value.get("requestId") or re.sub(r"[^A-Za-z0-9._:-]", "", run["run_id"])[:64]
    body = {"requestId": request_id, "actionKey": value["actionKey"], "params": value["params"],
            "target": {"mode": "device", "value": value["deviceId"]},
            **({"agentId": value["agentId"]} if value.get("agentId") else {})}
    receipts = business("action_receipts")
    binding = sha256(json.dumps(body, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()).hexdigest()

    async def dispatch():
        result = receipts.data(await receipts.request("response", "execute_resp_agent_actions", {"body": body}))
        return {"binding": binding, "receipt": result}

    await progress(node_id, status="running", result={"requestId": request_id})
    try:
        lookup = await once(f"emergency-action:{request_id}", dispatch)
        claim = lookup.get("result")
        if lookup.get("state") == "responded" and isinstance(claim, dict):
            if claim.get("binding") != binding:
                return stop(value, "request-binding-conflict", "原 requestId 属于其他动作、执行点或参数", requestId=request_id)
            return {**value, "requestId": request_id, "receipt": claim.get("receipt"), "stage": "accepted"}
    except (RuntimeError, ValueError) as error:
        return {**value, "requestId": request_id, "stage": "execute-unknown", "message": receipts.safe_detail(error),
                "recovery": "只按原 requestId 查询，不换号或重放执行"}
    return {**value, "requestId": request_id, "stage": "execute-unknown", "recovery": "按原 requestId 查询"}


async def observe(value):
    if not value.get("requestId") or value.get("stage") not in ("accepted", "execute-unknown"):
        return value
    receipts = business("action_receipts")
    try:
        executions = receipts.data(await receipts.request("response", "get_resp_agent_actions_executions",
                                                         {"requestId": value["requestId"]}, read=True))
    except (RuntimeError, ValueError) as error:
        return {**value, "stage": "observe-unknown", "message": receipts.safe_detail(error), "recovery": "保留原 requestId 查询"}
    return {**value, "executions": executions, "stage": "execute-unknown" if value["stage"] == "execute-unknown" else "observed",
            "message": value.get("message") or "以原请求执行记录为准；受理不等于设备生效"}


async def result(value):
    action = value.get("action")
    if not isinstance(action, dict):
        return value
    fields = ("actionKey", "name", "risk", "reversible", "rollbackAction")
    return {**value, "action": {key: action[key] for key in fields if key in action}}
