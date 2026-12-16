"""按原任务、原审批节点和配置的服务身份核对审批回执。"""

import asyncio
import json
import re

from hep_lfx import business, progress


RECOVERY = "保留原 SOC 任务及 Run，只查原状态，不重放审批或下发"
MISSING = object()


def identifier(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value) is not None


def binding(raw, task_id):
    if not isinstance(raw, dict) or not isinstance(task_id, str) or not re.fullmatch(r"[0-9]+", task_id):
        return None
    if str(raw.get("id")) != task_id or not all(identifier(raw.get(key)) for key in ("taskNo", "workflowInstanceId")):
        return None
    return {"id": task_id, "taskNo": raw["taskNo"], "workflowInstanceId": raw["workflowInstanceId"]}


def same_task(raw, known):
    return isinstance(raw, dict) and binding(raw, known["id"]) == known


def pending(summary, relation, known, account):
    if (not same_task(relation, known) or relation.get("status") != "PENDING_APPROVAL"
            or relation.get("executeAfterApproval") is not False or relation.get("autoState") != "NONE"
            or relation.get("executedAt", MISSING) is not None):
        return None
    if not isinstance(summary, dict) or any(summary.get(key) != expected for key, expected in {
        "instanceId": known["workflowInstanceId"], "ticketTypeCode": "POLICY_DISPATCH",
        "status": "RUNNING", "initiator": account,
    }.items()):
        return None
    active, current = summary.get("activeNodes"), summary.get("currentNodes")
    if not isinstance(active, list) or len(active) != 1 or not isinstance(current, list) or len(current) != 1 or summary.get("handledNodes") != []:
        return None
    node, work = active[0], current[0]
    if not isinstance(node, dict) or not isinstance(work, dict):
        return None
    if (not identifier(node.get("nodeId")) or summary.get("currentNodeId") != node["nodeId"]
            or node.get("nodeType") != "approval-task" or node.get("status") != "PENDING"
            or work.get("status") != "PENDING" or node.get("nodeName") != work.get("nodeName")
            or not identifier(work.get("taskId"))):
        return None
    candidates = work.get("candidateUsers")
    eligible = work.get("assignee") == account or (work.get("assignee", MISSING) is None
                and work.get("candidatesTruncated") is False and isinstance(candidates, list) and account in candidates)
    return {"taskId": work["taskId"], "instanceId": summary["instanceId"], "nodeId": node["nodeId"]} if eligible else None


def matches(raw, expected, status, account):
    if not isinstance(raw, dict) or any(raw.get(key) != value for key, value in expected.items()):
        return False
    if raw.get("nodeType") != "approval-task" or raw.get("status") != status:
        return False
    if status == "PENDING":
        return raw.get("assignee", MISSING) in (None, account) and raw.get("endTime", MISSING) is None
    return raw.get("assignee") == account and isinstance(raw.get("endTime"), str) and bool(raw["endTime"])


def ready(relation, detail, known):
    if not same_task(relation, known) or not isinstance(detail, dict) or not same_task(detail.get("task"), known):
        return False
    task = detail["task"]
    return (relation.get("status") in ("APPROVED", "READY") and task.get("status") == relation.get("status")
            and relation.get("executeAfterApproval") is False and relation.get("autoState") == "NONE"
            and isinstance(task.get("approvedAt"), str) and bool(task["approvedAt"]) and relation.get("approvedAt") == task["approvedAt"]
            and relation.get("executedAt", MISSING) is None and task.get("executedAt", MISSING) is None
            and task.get("finishedAt", MISSING) is None and detail.get("deviceRuns") == [])


def classify(body):
    if not isinstance(body, dict) or type(body.get("code")) is not int:
        return None
    if body["code"] == 200 and body.get("success") is True:
        return "accepted"
    if 400 <= body["code"] < 500 and body.get("success") is False:
        return "rejected"
    return None


def approval_receipt(raw):
    if not isinstance(raw, dict) or raw.get("isError") is True or raw.get("ok") is False:
        return None
    if "content" in raw and "contents" in raw:
        return None
    parts = raw.get("contents", raw.get("content", MISSING))
    structured = raw.get("structuredContent", MISSING)
    if parts is MISSING:
        return classify(raw if structured is MISSING or structured is None else structured)
    if (not isinstance(parts, list) or len(parts) != 1 or not isinstance(parts[0], dict)
            or not isinstance(parts[0].get("text"), str)):
        return None
    try:
        outcome = classify(json.loads(parts[0]["text"]))
    except ValueError:
        return None
    return outcome if structured is MISSING or outcome == classify(structured) else None


def approval_stop(stage, message, **evidence):
    return {"stage": stage, "message": message, "proceed": False, **evidence}


async def read_policy(alias, operation, args):
    soc = business("policy_soc")
    return soc.data(await soc.request(alias, operation, args, read=True))


async def read_work_item(expected):
    return await read_policy("workflow", "get_workflow_task_by_task_id", {"taskId": expected["taskId"]})


async def read_related(instance_id):
    return await read_policy("ingest", "get_dispatch_task_by_workflow_tracking", {"instanceId": instance_id})


async def read_pending(known, account):
    instance_id = known["workflowInstanceId"]
    summary, relation = await asyncio.gather(
        read_policy("workflow", "get_workflow_instance_approval_summary", {"instanceId": instance_id}),
        read_related(instance_id),
    )
    expected = pending(summary, relation, known, account)
    return expected if expected and matches(await read_work_item(expected), expected, "PENDING", account) else None


async def observe_approval(known, expected, account):
    task_id, instance_id = known["id"], known["workflowInstanceId"]
    work, relation, detail = await asyncio.gather(
        read_work_item(expected), read_related(instance_id),
        read_policy("ingest", "get_admin_dispatch_task_by_id", {"id": task_id}), return_exceptions=True,
    )
    detail = business("policy_soc").object_of(detail)
    evidence = {"workflowInstanceId": instance_id, "approvalTaskId": expected["taskId"],
                "approvalObserved": matches(work, expected, "APPROVED", account)}
    if binding(detail.get("task"), task_id) == known:
        evidence.update(task=detail["task"], detail=detail)
    return evidence, evidence["approvalObserved"] and ready(relation, detail, known)


async def confirm(task_id, task, account, node_id):
    known = binding(task, task_id)
    if not known:
        return approval_stop("approval-binding-unavailable", "SOC 原任务没有可核对的审批流程关联，未发审批或下发")
    instance_id = known["workflowInstanceId"]
    try:
        expected = await read_pending(known, account)
    except Exception as error:
        return approval_stop("approval-discovery-failed", f"SOC 原审批待办读取失败，未发审批或下发：{error}", workflowInstanceId=instance_id)
    if not expected:
        return approval_stop("approval-binding-unavailable", "原流程没有唯一且与服务身份匹配的在办审批节点，未发审批或下发", workflowInstanceId=instance_id)
    evidence = {"workflowInstanceId": instance_id, "approvalTaskId": expected["taskId"]}
    await progress(node_id, status="running", result={"taskId": task_id, **evidence, "approval": "dispatching"})
    try:
        raw = await business("policy_soc").send("workflow", "approve_workflow_task", {"taskId": expected["taskId"],
                                         "body": {"comment": f"策略变更编排办理原待办；策略下发任务 {known['taskNo']}"}})
        outcome = approval_receipt(raw)
    except Exception:
        outcome = None
    facts, can_dispatch = await observe_approval(known, expected, account)
    if outcome is None:
        return approval_stop("approval-unknown", "审批回执不明，只回查原待办和原任务；未再次审批或下发", **facts)
    if outcome == "rejected":
        return approval_stop("approval-rejected", "SOC 未接受本次审批请求，只回查原待办和原任务；未下发", **facts)
    if not can_dispatch:
        return approval_stop("approval-not-ready", "未同时取得原待办获批与原任务可执行证据，未发下发请求", **facts)
    await progress(node_id, status="running", result={"taskId": task_id, **evidence, "approval": "approved"})
    return {**facts, "stage": "approved", "proceed": True}


def device_readback(detail, task_id, device_id):
    if not isinstance(detail, dict) or not identifier(task_id) or not identifier(device_id):
        return None
    task = detail.get("task")
    counts = {"status": "SUCCESS", "deviceCount": 1, "changeCount": 1, "successDeviceCount": 1, "failedDeviceCount": 0}
    if not isinstance(task, dict) or str(task.get("id")) != task_id or any(task.get(key) != value for key, value in counts.items()):
        return None
    changes, runs = detail.get("changes"), detail.get("deviceRuns")
    if not isinstance(changes, list) or len(changes) != 1 or not isinstance(runs, list) or len(runs) != 1:
        return None
    change, run = changes[0], runs[0]
    if not isinstance(change, dict) or not isinstance(run, dict):
        return None
    return readback_proof(change, run, task_id, device_id)


def readback_proof(change, run, task_id, device_id):
    if not all(item.get("id") is not None and identifier(str(item["id"])) and str(item.get("taskId")) == task_id
               and item.get("deviceId") == device_id for item in (change, run)):
        return None
    if [change.get(key) for key in ("vendor", "configKind", "operation", "status")] != ["opnsense", "ACL", "ADD", "APPLIED"]:
        return None
    if run.get("status") != "SUCCESS" or run.get("channel") != "opnsense-filter" or not isinstance(run.get("sshTranscript"), str):
        return None
    try:
        proof = json.loads(change.get("renderedRollbackCommands"))
    except (TypeError, ValueError):
        return None
    if not isinstance(proof, dict) or proof.get("type") != "opnsense-template-execution-v1" or proof.get("phase") != "VERIFIED":
        return None
    uuid = proof.get("uuid")
    if (not isinstance(uuid, str) or not re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", uuid)
            or uuid != change.get("targetExternalId") or not isinstance(proof.get("effectiveRule"), dict)):
        return None
    lines = run["sshTranscript"].splitlines()
    if not lines or lines[0] != f"=== change#{change['id']} ADD ===" or "[template] 配置与运行态回读通过" not in lines:
        return None
    return {"changeId": str(change["id"]), "deviceRunId": str(run["id"]), "ruleUuid": uuid}
