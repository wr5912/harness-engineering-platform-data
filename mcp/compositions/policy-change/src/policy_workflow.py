"""根据已核对的策略预览推进原任务并交付可追溯的回执。"""

from hep_lfx import business, current_run, progress


def prepare(value, _config, _context):
    return {"input": value}


async def resolve(value, node_id):
    try:
        if value["stop"] == "draft" and not current_run.get().get("caller_binding"):
            return {"stop": "draft", "proceed": False, "stage": "draft-context-required",
                    "message": "保存草稿需要可信会话归属"}
        if value["stop"] == "apply":
            value = await business("policy_confirmation").restore(value)
            if value.get("proceed") is False:
                return value
            value = await business("policy_confirmation").claim(value)
            if value.get("proceed") is False:
                return value
        return await business("policy_input").resolve(value, node_id)
    except (ValueError, RuntimeError) as error:
        await progress(node_id, status="failed", error=business("soc_receipt").safe_detail(error))
        raise


async def preview(value, node_id):
    if value.get("proceed") is False:
        return value
    checked = await business("policy_risk").preview(value, node_id)
    if value["stop"] == "preview":
        return {**checked, **await business("policy_confirmation").freeze(checked)}
    return checked


def unbound(value, message):
    result = business("policy_risk").stop(value, "task-binding-unavailable", message)
    return {**result, "recovery": business("policy_approval").RECOVERY}


async def draft(value, node_id):
    if not value.get("proceed") or value.get("taskId"):
        return value
    soc, risk = business("policy_soc"), business("policy_risk")
    run_id = current_run.get()["run_id"]
    body = {"name": value.get("name", f"策略变更 {run_id}"), "changeReason": value.get("changeReason", "用户授权的策略变更"),
            "changes": [item["change"] for item in value["items"]]}
    known = value
    try:
        created = soc.data(await soc.request("ingest", "create_admin_dispatch_task", {"body": body}))
        raw = created.get("id", created.get("taskId")) if isinstance(created, dict) else created
        if not raw or isinstance(raw, bool) or not isinstance(raw, (str, int)):
            return risk.stop(value, "create-unknown", "建任务回执缺少原 ID，停止，不重建")
        task_id = str(raw)
        known = {**value, "taskId": task_id}
        await progress(node_id, status="running", result={"taskId": task_id})
        detail, task = await risk.read_task(task_id)
        if risk.auto_dispatch(soc.for_run()) and str(task.get("id")) != task_id:
            return unbound(known, "建单后回读未能关联原任务，不送审")
        return {**known, "task": task, "detail": detail, "stage": "draft", "proceed": value["stop"] == "apply"}
    except Exception as error:
        return {**risk.stop(known, "create-unknown", str(error)), "recovery": "先查询 AISOC 原任务；无法唯一确认时不得重新创建"}


async def task_for_submit(value, config):
    soc, risk = business("policy_soc"), business("policy_risk")
    automatic, task_id = risk.auto_dispatch(config), value["taskId"]
    previous = value.get("detail")
    if not automatic and isinstance(previous, dict):
        return previous, previous.get("task", previous), None
    detail, task = await risk.read_task(task_id)
    if not automatic:
        return detail, task, None
    checked = {**value, "detail": detail, "task": task}
    if str(task.get("id")) != task_id:
        return detail, task, unbound(value, "SOC 回读未能关联原任务，不送审")
    if task.get("status") == "DRAFT":
        old = soc.object_of(previous).get("changes")
        new = detail.get("changes")
        if not isinstance(old, list) or not old or not isinstance(new, list) or soc.canonical(old) != soc.canonical(new):
            stopped = risk.stop(checked, "preview-confirmation-required", "原草稿规则已变化或当前内容不可核对，未提交审批")
            return detail, task, {**stopped, "recovery": business("policy_approval").RECOVERY}
    return detail, task, None


def approval_body(value, precheck, known, config):
    soc, risk = business("policy_soc"), business("policy_risk")
    if risk.precheck_hard(precheck):
        return None, risk.stop(known, "precheck-blocked")
    fingerprint = risk.draft_fingerprint(value["taskId"], precheck, known["detail"].get("changes"))
    expected = value.get("dispatchPreviewFingerprint")
    if risk.auto_dispatch(config) and isinstance(expected, str) and expected.startswith("draft:") and fingerprint != expected:
        stopped = risk.stop(known, "preview-confirmation-required", "原草稿当前预检已变化，按原任务重新预览，未提交审批")
        return None, {**stopped, "recovery": business("policy_approval").RECOVERY}
    source_fingerprint = risk.text(precheck.get("reviewFingerprint"))
    body = {"reviewFingerprint": source_fingerprint} if source_fingerprint else {}
    if risk.precheck_review(precheck):
        if not fingerprint:
            return None, risk.waiting(known, None, "SOC 未返回最新预检指纹，不能提交")
        reports, previous = precheck.get("perDevice"), value.get("confirmedPreviewFacts")
        ack = soc.object_of(value.get("riskAck"))
        exact = (bool(risk.text(ack.get("reason"))) and isinstance(previous, list) and isinstance(reports, list) and bool(reports)
                 and all(risk.text(soc.object_of(item).get("deviceId")) for item in reports)
                 and sorted(risk.facts(item) for item in reports) == previous)
        if not risk.accepted(value, fingerprint) and not exact:
            return None, risk.waiting(known, fingerprint, "原草稿预检有待确认风险，或与已确认的预览不一致；未提交审批")
        body.update(riskAccepted=True, riskReason=ack["reason"])
    elif value.get("riskAck"):
        return None, risk.waiting(known, None, "原草稿的预检风险已变化，不能沿用原确认")
    return body, None


async def submit(value, _node_id):
    if not value.get("proceed"):
        return value
    soc, risk = business("policy_soc"), business("policy_risk")
    config, task_id = soc.for_run(), value["taskId"]
    detail, task = value.get("detail"), value.get("task")
    try:
        detail, task, stopped = await task_for_submit(value, config)
        if stopped:
            return stopped
        if task.get("status") == "DRAFT":
            precheck = await risk.read_precheck(task_id)
            body, stopped = approval_body(value, precheck, {**value, "detail": detail, "task": task, "precheck": precheck}, config)
            if stopped:
                return stopped
            await soc.request("ingest", "submit_admin_dispatch_task", {"id": task_id, "body": body})
            detail, task = await risk.read_task(task_id)
        elif risk.auto_dispatch(config):
            return {**risk.stop({**value, "detail": detail, "task": task}, "existing-task-not-draft"),
                    "recovery": business("policy_approval").RECOVERY}
        return {**value, "detail": detail, "task": task, "stage": "submitted", "proceed": True}
    except Exception as error:
        try:
            detail, task = await risk.read_task(task_id)
        except Exception:
            pass
        return {**risk.stop({**value, "detail": detail, "task": task}, "submit-unknown", str(error)),
                "recovery": "按原 taskId 核对，禁止重放提交"}


async def approval(value, node_id):
    if not value.get("proceed"):
        return value
    soc, risk, approvals = business("policy_soc"), business("policy_risk"), business("policy_approval")
    config, status = soc.for_run(), soc.object_of(value.get("task")).get("status")
    if not risk.auto_dispatch(config):
        accepted = ("APPROVED", "READY", "SUCCESS", "PARTIAL_SUCCESS", "PARTIAL", "FAILED", "RUNNING", "EXECUTING")
        return {**value, "stage": "approved" if status == "APPROVED" else "waiting", "proceed": status in accepted,
                "recovery": "按原 taskId 查询；需要审批时办理关联的真实待办"}
    service_account = risk.account(config)
    if not config.get("connections", {}).get("workflow") or not service_account:
        return risk.approval_unavailable(value)
    if value["stage"] != "submitted" or status != "PENDING_APPROVAL":
        return {**risk.stop(value, "approval-not-ready"), "recovery": approvals.RECOVERY}
    verified = await approvals.confirm(value["taskId"], value.get("task"), service_account, node_id)
    return {**value, **verified, "recovery": approvals.RECOVERY}


async def execute(value, _node_id):
    soc, risk = business("policy_soc"), business("policy_risk")
    task = soc.object_of(value.get("task"))
    if task.get("status") not in ("APPROVED", "READY"):
        return value
    if risk.auto_dispatch(soc.for_run()) and (value["stage"] != "approved" or value.get("approvalObserved") is not True
        or not value.get("proceed") or not value.get("approvalTaskId") or not value.get("workflowInstanceId")
        or task.get("workflowInstanceId") != value["workflowInstanceId"] or str(task.get("id")) != value["taskId"]):
        return {**risk.stop(value, "approval-not-ready"), "recovery": business("policy_approval").RECOVERY}
    try:
        await soc.request("ingest", "execute_admin_dispatch_task", {"id": value["taskId"]})
        return {**value, "stage": "accepted"}
    except Exception as error:
        return {**value, "stage": "execute-unknown", "message": str(error), "recovery": "按原 taskId 查询，禁止再次 execute 或创建任务"}


async def observe(value, _node_id):
    soc, risk, approvals = business("policy_soc"), business("policy_risk"), business("policy_approval")
    try:
        detail, task = await risk.read_task(value["taskId"])
        state = "execute-unknown" if value["stage"] == "execute-unknown" else "observed"
        result = {**value, "task": task, "detail": detail, "stage": state}
        if not risk.auto_dispatch(soc.for_run()):
            result.setdefault("message", "以 AISOC 原任务及设备明细为准；提交受理和预览不能证明设备已生效")
            return result
        if str(task.get("id")) != value["taskId"] or task.get("workflowInstanceId") != value.get("workflowInstanceId"):
            return {**value, "stage": "observe-unknown", "message": "SOC 回读未能关联原任务", "recovery": approvals.RECOVERY}
        changes = value.get("changes", [])
        device_id = soc.object_of(value.get("aclAdd")).get("deviceId")
        if not device_id and len(changes) == 1:
            device_id = changes[0].get("deviceId")
        evidence = approvals.device_readback(detail, value["taskId"], device_id) if device_id else None
        if evidence:
            result["deviceReadback"] = evidence
            if state != "execute-unknown":
                result["stage"] = "device-verified"
        message = "同一 SOC 原任务的设备执行及规则回读均有记录" if evidence else "未取得受支持的规则回读证据；按原任务核对设备执行和规则回读"
        result.setdefault("message", message)
        return result
    except Exception as error:
        return {**value, "stage": "observe-unknown", "message": str(error), "recovery": "保留原 taskId 查询，不重放写入"}


async def result(value, _node_id):
    response = dict(value)
    changes = response.pop("changes", None)
    if changes is not None:
        response["requestedChanges"] = [{key: item for key, item in change.items() if key != "contracts"} for change in changes]
    return response
