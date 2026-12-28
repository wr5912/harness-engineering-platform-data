"""用真实预览和在案预检绑定策略确认。"""

import asyncio
import re

from hep_lfx import business


def auto_dispatch(config):
    options = config.get("options", {})
    return options.get("autoApproveAndDispatch") is True or options.get("confirmedDispatch") is True


def account(config):
    selected = config.get("options", {}).get("workflowServiceAccount")
    return selected if isinstance(selected, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,128}", selected) else None


def text(value):
    return value.strip() if isinstance(value, str) else ""


def stop(value, stage, message=None):
    return {**value, "proceed": False, "stage": stage, **({"message": message} if message else {})}


def approval_unavailable(value):
    return stop(value, "approval-connection-unavailable", "未配置本编排的 SOC 审批连接或服务身份，未建单或送审")


def hard(value):
    report = business("policy_soc").object_of(value)
    return (report.get("blocked") is True or report.get("success") is False or report.get("analysisComplete") is False
            or report.get("status") in ("CONFLICT", "INCOMPLETE") or report.get("changeIntroducesHard") is True
            or any(isinstance(row, dict) and row.get("blocksSubmission") is True for row in report.get("conflicts") or []))


def needs_review(value):
    report = business("policy_soc").object_of(value)
    return (any(report.get(key) is True for key in ("reviewRequired", "riskAcceptanceRequired", "overallHasConflict"))
            or report.get("status") == "REVIEW_REQUIRED")


def precheck_hard(report):
    return hard(report) or any(hard(row) for row in report.get("perDevice") or [])


def precheck_review(report):
    return needs_review(report) or any(needs_review(row) for row in report.get("perDevice") or [])


def facts(value):
    soc = business("policy_soc")
    report = soc.object_of(value)
    facts = {key: report[key] for key in ("deviceId", "status", "baseline") if key in report}
    for key in ("conflicts", "optimizations", "positionHints", "mergeSuggestions", "unanalyzed", "policyBehaviors"):
        rows = report.get(key)
        facts[key] = sorted({soc.canonical(row) for row in rows}) if isinstance(rows, list) else None
    return soc.canonical(facts)


def accepted(value, fingerprint):
    ack = business("policy_soc").object_of(value.get("riskAck"))
    return bool(fingerprint and ack.get("fingerprint") == fingerprint and text(ack.get("reason")))


def waiting(value, fingerprint, reason):
    return {**stop(value, "risk-confirmation-required"), "riskReview": {
        "required": True, "acknowledged": False, "fingerprint": fingerprint, "reason": reason,
    }}


def draft_fingerprint(task_id, report, changes):
    if text(report.get("reviewFingerprint")):
        return "draft:" + business("policy_soc").digest([task_id, report["reviewFingerprint"], changes,
                                                         sorted(facts(row) for row in report.get("perDevice") or [])])
    return None


def check_apply(value, config, requested):
    if not auto_dispatch(config) or value["stop"] != "apply" or not value.get("proceed"):
        return value
    if not requested or value.get("dispatchPreviewFingerprint") != requested:
        return stop(value, "preview-confirmation-required", "本次预览指纹缺失或设备、规则、位置、风险已变化，未建单或送审")
    return value if config.get("connections", {}).get("workflow") and account(config) else approval_unavailable(value)


async def read_task(task_id):
    soc = business("policy_soc")
    detail = soc.data(await soc.request("ingest", "get_admin_dispatch_task_by_id", {"id": task_id}, read=True))
    return detail, detail.get("task", detail)


async def read_precheck(task_id):
    soc = business("policy_soc")
    return soc.data(await soc.request("ingest", "precheck_admin_dispatch_task", {"id": task_id}, read=True))


async def preview_existing(value, config, requested):
    task_id = value["taskId"]
    detail, task = await read_task(task_id)
    mode, automatic = value["stop"], auto_dispatch(config)
    if automatic and str(task.get("id")) != task_id:
        return stop(value, "task-binding-unavailable", "SOC 回读未能关联指定任务，不预检或提交")
    checked = {**value, "task": task, "detail": detail, "stage": "existing", "proceed": mode == "apply"}
    status = task.get("status")
    if (mode == "preview" or automatic and mode == "apply") and status == "DRAFT":
        report = await read_precheck(task_id)
        fingerprint = draft_fingerprint(task_id, report, detail.get("changes"))
        checked.update(precheck=report, proceed=False)
        if automatic and fingerprint:
            checked["dispatchPreviewFingerprint"] = fingerprint
        if precheck_hard(report):
            return stop(checked, "precheck-blocked")
        if mode == "preview" or not fingerprint:
            return waiting(checked, fingerprint, "请核对本任务当前预检中的具体风险") if precheck_review(report) else checked
        if (not accepted(value, fingerprint) if precheck_review(report) else value.get("riskAck")):
            return waiting(checked, fingerprint, "原草稿的预检或风险已变化，未提交")
        return check_apply({**checked, "proceed": True}, config, requested)
    if automatic and mode == "apply":
        return stop(checked, "existing-task-not-draft", "当前链路仅续办经本次预览确认的原草稿；历史待审批或已执行任务只读核对")
    if mode == "apply" and value.get("riskAck") and status != "DRAFT":
        return waiting(checked, None, "原任务已不在草稿状态，不能复用风险确认；请按原任务状态核对")
    return checked


async def preview_item(raw):
    soc = business("policy_soc")
    change = {key: value for key, value in raw.items() if key != "contracts"}
    try:
        receipt = soc.data(await soc.request("ingest", "preview_admin_dispatch_task", {"body": change}, read=True))
        blocked = (receipt.get("success") is not True or receipt.get("online") is False or hard(receipt)
                   or hard(receipt.get("submissionDecision")) or hard(receipt.get("precheck")))
        return {"change": change, "preview": receipt, "status": "blocked" if blocked else "ready"}
    except Exception as error:
        return {"change": change, "status": "blocked", "error": str(error)}


def preview_identity(items):
    parts = []
    for item in items:
        preview = item["preview"]
        if not text(preview.get("renderedCommand")):
            return None
        parts.append([item["change"], preview["renderedCommand"], preview.get("rollbackCommand"),
                      preview.get("submissionDecision"), facts(preview.get("precheck"))])
    return business("policy_soc").digest(parts)


def confirm_preview(value, checked, config, prior, requested):
    soc = business("policy_soc")
    acl = checked.get("aclPreviewFingerprint")
    if "aclAdd" in value and not acl:
        return stop(checked, "preview", "SOC 未返回可核对的 ACL 渲染结果，未创建任务或提交")
    if value["stop"] == "draft":
        return checked
    if acl and value["stop"] == "apply" and prior != acl:
        return stop(checked, "preview-confirmation-required", "ACL 预览指纹缺失或规则、位置、预检已变化；请核对新的真实预览，未创建任务或提交")
    risky = [item for item in checked["items"] if needs_review(item["preview"].get("submissionDecision"))
             or needs_review(item["preview"].get("precheck"))]
    if not risky:
        if value["stop"] == "apply" and value.get("riskAck"):
            return waiting(checked, None, "预览风险已变化，不能沿用原确认")
        return check_apply(checked, config, requested)
    expected = sorted(facts(item["preview"].get("precheck")) for item in risky)
    fingerprint = "preview:" + soc.digest([[item["change"] for item in checked["items"]], expected])
    if value["stop"] == "preview" or not accepted(value, fingerprint):
        return waiting(checked, fingerprint, "请核对并确认本次预览中的具体风险")
    return check_apply({**checked, "confirmedPreviewFacts": expected}, config, requested)


async def preview(value, _node_id):
    soc = business("policy_soc")
    config = soc.for_run()
    request = dict(value)
    requested = request.pop("dispatchPreviewFingerprint", None)
    if "taskId" in request:
        return await preview_existing(request, config, requested)
    prior = request.pop("aclPreviewFingerprint", None)
    items = await asyncio.gather(*(preview_item(change) for change in request["changes"]))
    ready = all(item["status"] == "ready" for item in items)
    checked = {**request, "items": items, "stage": "preview", "proceed": request["stop"] != "preview" and ready}
    if not ready:
        return checked
    identity = preview_identity(items)
    if identity and "aclAdd" in request:
        checked["aclPreviewFingerprint"] = "acl:" + identity
    if identity and auto_dispatch(config):
        checked["dispatchPreviewFingerprint"] = "dispatch:" + soc.digest([request.get("name"), request.get("changeReason"), identity])
    return confirm_preview(request, checked, config, prior, requested)
