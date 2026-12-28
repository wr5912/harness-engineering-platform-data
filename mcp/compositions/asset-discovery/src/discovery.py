"""在原生 Run 中编排已授权的 SOC 资产发现操作。"""

from asyncio import sleep
from time import monotonic

from hep_lfx import McpInvocationError, business, current_run, invoke, progress


CONNECTION = "ai-soc-master"
PROBE = "create_soc_asset_probe"
IDENTIFY = "create_soc_discovery_identify"
PLAN = "create_soc_discovery_tasks"
SCOPE = "get_soc_discovery_tasks_scope"
START = "start_soc_discovery_tasks"
TASK = "get_soc_discovery_tasks_by_task_id"
COUNTS = ("total", "doneCount", "adoptedCount", "pendingCount", "unreachableCount")
MAX_OBSERVE_SECONDS = 25 * 60
POLL_SECONDS = 10


class NotSent(RuntimeError):
    """宿主确认当前步骤未派发。"""


class Rejected(RuntimeError):
    """宿主收到明确拒绝，未受理当前操作。"""


def _bound_connection(config, context):
    if config.get("connections", {}).get("master") != CONNECTION:
        raise ValueError("资产发现仅接受已登记的 SOC 主数据连接")
    if not context.get("connection_fingerprints", {}).get(CONNECTION):
        raise NotSent("SOC 连接未冻结，禁止派发")


def prepare(value, config, context):
    _bound_connection(config, context)
    scope = business("scope").requested(value)
    return {"scope": {"count": scope["targetCount"],
                      "requested": {"ranges": scope["ranges"], "excluded_ranges": scope["excluded_ranges"]}}}


def route(value):
    scope = business("scope").requested(value)
    requested = current_run.get()["shared"]["scope"]["requested"]
    if scope["ranges"] != requested["ranges"] or scope["excluded_ranges"] != requested["excluded_ranges"]:
        raise ValueError("流程范围与 Run 准备阶段记录的范围不符")
    facts = {"task": None, "findings": None}
    if scope["branch"] == "single":
        facts = {"ip": scope["ranges"], "connectivity": None, "identification": None}
    return {**scope, "facts": facts}


def _private():
    # 预览哈希和派发记录仅属于本次 Python 执行，不进入节点数据或持久化快照。
    return current_run.get().setdefault("asset_discovery_private", {})


async def _invoke(operation, args):
    run = current_run.get()
    _private()["operation"] = operation
    _bound_connection(run["config"], run["shared"])
    if operation not in (SCOPE, TASK):
        sent = _private().setdefault("sent", set())
        if operation in sent:
            raise NotSent("同一 Run 的此步骤已有派发记录；不重复派发")
        sent.add(operation)
    try:
        reply = await invoke(CONNECTION, operation, args)
    except McpInvocationError as error:
        if error.outcome == "rejected":
            raise Rejected("SOC 明确拒绝本次操作") from None
        if error.outcome == "not_dispatched":
            reason = "SOC 连接目标已变化，禁止切换" if error.code == "connection_changed" else "SOC 操作未派发"
            raise NotSent(reason) from None
        raise
    return business("receipts").unwrap(reply)


async def _checkpoint(node, stage, **evidence):
    await progress(f"{node}/evidence-{stage}", status="completed", result={"stage": stage, "connection": CONNECTION, **evidence})


def _fail(value, code, reason, status="failed"):
    return {**value, "outcome": status, "code": code, "reason": reason}


def _dependency(error):
    receipts = business("receipts")
    if isinstance(error, (receipts.Refusal, Rejected, NotSent)):
        return str(error)
    if isinstance(error, receipts.InvalidReply):
        return f"阶段=decode；{error}"
    stage = getattr(error, "stage", None)
    if stage not in ("discovery", "invocation", "configuration", "decode"):
        stage = "invocation_or_decode"
    status = getattr(error, "status", None)
    detail = f"；MCP调度状态={status}" if type(status) is int else ""
    reason = "超时" if getattr(error, "name", None) == "TimeoutError" else "未取得可核对的 SOC 回执"
    return f"阶段={stage}{detail}；{reason}"


def _unavailable(value, operation, error):
    reason = f"连接={CONNECTION}；操作={operation}；{_dependency(error)}；不重发"
    if isinstance(error, (business("receipts").Refusal, Rejected)):
        return _fail(value, "soc_rejected", reason)
    if isinstance(error, NotSent):
        return _fail(value, "not_sent", reason)
    return _fail(value, "acceptance_unknown", reason, "unknown")


async def _single(value, node, *, operation, stage, fact, args, mismatch):
    receipts = business("receipts")
    await _checkpoint(node, f"{stage}-intent", operation=operation)
    try:
        reply = await _invoke(operation, args)
        if "ip" in reply and reply["ip"] != value["ranges"]:
            return _fail(value, "target_mismatch", mismatch)
        await _checkpoint(node, stage, receipt_sha256=receipts.digest(reply))
        return {**value, "facts": {**value["facts"], fact: receipts.safe_facts(reply)}}
    except Exception as error:
        return _unavailable(value, operation, error)


async def probe(value, node):
    return await _single(value, node, operation=PROBE, stage="probe", fact="connectivity",
                         args={"ip": value["ranges"], "mode": "hybrid"}, mismatch="连通性回执 IP 与原目标不符")


async def identify(value, node):
    if value.get("outcome"):
        return value
    result = await _single(value, node, operation=IDENTIFY, stage="identify", fact="identification",
                           args={"ip": value["ranges"]}, mismatch="识别回执 IP 与原目标不符")
    return {"outcome": "completed", **result}


def _preview_id(reply):
    receipts = business("receipts")
    fields = [record[key] for record in (reply, reply.get("task")) if isinstance(record, dict)
              for key in ("taskId", "id") if key in record]
    task_id = receipts.task_id(next((item for item in fields if item is not None), None))
    if task_id and all(receipts.task_id(item) == task_id for item in fields):
        return task_id
    return None


async def plan(value, node):
    await _checkpoint(node, "prepare-intent", operation=PLAN, autoAdopt=False)
    args = {"includedRanges": value["ranges"], "autoAdopt": False}
    if value["excluded_ranges"]:
        args["excludedRanges"] = value["excluded_ranges"]
    try:
        reply = await _invoke(PLAN, args)
        task_id = _preview_id(reply)
        if not task_id:
            return _fail(value, "acceptance_unknown", "准备回执缺少一致的预览任务号；不重发", "unknown")
        await _checkpoint(node, "prepared", previewTaskId=task_id, receipt_sha256=business("receipts").digest(reply))
        reply_value = {**value, "previewTaskId": task_id}
        preview_hash = reply.get("previewHash")
        if reply.get("stage") != "preview" or not business("scope").matches(reply, value) or not isinstance(preview_hash, str) or not preview_hash:
            return _fail(reply_value, "prepare_mismatch", "准备回执不含一致的预览范围、哈希和 autoAdopt；未启动")
        _private()["preview_hash"] = preview_hash
        return reply_value
    except Exception as error:
        return _unavailable(value, PLAN, error)


async def verify(value, node):
    if value.get("outcome"):
        return value
    receipts = business("receipts")
    preview_id = value["previewTaskId"]
    try:
        scope = await _invoke(SCOPE, {"taskId": preview_id})
        preview_hash = _private().get("preview_hash")
        valid = (receipts.identity(preview_id, scope, "taskId", "id") and business("scope").matches(scope, value)
                 and scope.get("stage") == "preview" and scope.get("canStart") is True
                 and scope.get("requiresConfirmation") is True and bool(preview_hash) and scope.get("previewHash") == preview_hash)
        await _checkpoint(node, "scope", previewTaskId=preview_id, verified=valid, receipt_sha256=receipts.digest(scope))
        if not valid:
            return _fail(value, "scope_mismatch", "原准备或 scope 的对象、范围、排除、哈希或 autoAdopt 不一致；未启动")
        return {**value, "scopeVerified": True}
    except Exception as error:
        return _fail(value, "scope_unavailable", f"连接={CONNECTION}；操作={SCOPE}；{_dependency(error)}；未启动")


def _linked(task, task_id, expected):
    receipts = business("receipts")
    if not isinstance(task, dict) or not receipts.identity(task_id, task, "id", "taskId"):
        return False
    coverage = task.get("coverageJson")
    if isinstance(coverage, str):
        try:
            coverage = receipts.parse(coverage)
        except ValueError:
            return False
    return (isinstance(coverage, dict) and receipts.identity(expected["previewTaskId"], coverage, "previewTaskId")
            and business("scope").matches(coverage, expected))


async def start(value, node):
    if value.get("outcome"):
        return value
    preview_hash = _private().get("preview_hash")
    if not value.get("scopeVerified") or not preview_hash:
        return _fail(value, "scope_unavailable", "缺少原 Run 已核对的预览证据；不启动")
    del _private()["preview_hash"]
    preview_id = value["previewTaskId"]
    await _checkpoint(node, "start-intent", operation=START, previewTaskId=preview_id)
    receipts = business("receipts")
    try:
        reply = await _invoke(START, {"taskId": preview_id, "body": {"previewHash": preview_hash}})
        task_id = receipts.task_id(reply.get("taskId"))
        if not _linked(reply.get("task"), task_id, value):
            return {**value, "startUnknown": True}
        await _checkpoint(node, "started", previewTaskId=preview_id, taskId=task_id, receipt_sha256=receipts.digest(reply))
        return {**value, "taskId": task_id}
    except (receipts.Refusal, Rejected, NotSent) as error:
        return _unavailable(value, START, error)
    except Exception as error:
        return {**value, "startUnknown": True, "startDiagnostic": _dependency(error)}


def _valid_finding(row, task_id, value):
    receipts = business("receipts")
    scope = business("scope")
    return (isinstance(row, dict) and scope.contains(row.get("ip"), value["included"])
            and not scope.contains(row.get("ip"), value["excluded"])
            and ("taskId" not in row or receipts.identity(task_id, row, "taskId"))
            and ("findingId" not in row or "id" not in row or receipts.record_id(row["findingId"]) == receipts.record_id(row["id"])))


def _complete(value, task, findings):
    receipts = business("receipts")
    observed = {**value, "facts": {"task": receipts.safe_facts(task), "findings": receipts.safe_facts(findings)}}
    if task["status"] == "failed":
        return _fail(observed, "soc_task_failed", "SOC 原执行任务返回 failed")
    missing = [key for key in COUNTS if not receipts.safe_integer(task.get(key)) or task[key] < 0]
    ids = [receipts.record_id(row.get("findingId") if row.get("findingId") is not None else row.get("id")) for row in findings or ()]
    if missing or task["doneCount"] != task["total"] or findings is None or None in ids or len(ids) != len(set(ids)):
        detail = f"；缺少有效计数：{', '.join(missing)}" if missing else ""
        return _fail(observed, "incomplete_result", f"未通过终态完整性核对{detail}；不能按空结果或完整候选使用", "incomplete")
    return {**observed, "outcome": "completed", "reason": "保留 SOC 回执中的全部记录；未核实 SOC 是否对候选集合截断或分页"}


async def _finish(value, node, reply):
    task_id, preview_id = value["taskId"], value["previewTaskId"]
    receipts = business("receipts")
    try:
        final_scope = await _invoke(SCOPE, {"taskId": preview_id})
    except Exception as error:
        return _fail(value, "scope_unavailable", f"终态预览 scope 不可核对；{_dependency(error)}")
    if not receipts.identity(preview_id, final_scope, "taskId", "id") or not business("scope").matches(final_scope, value):
        return _fail(value, "scope_mismatch", "终态预览 scope 发生变化，禁止使用候选")
    findings = reply.get("findings")
    if not isinstance(findings, list):
        findings = None
    if findings is not None and any(not _valid_finding(row, task_id, value) for row in findings):
        return _fail(value, "finding_mismatch", "回执含非授权范围、排除项或与原执行不一致的记录，禁止使用候选")
    task = reply["task"]
    await _checkpoint(node, "terminal", previewTaskId=preview_id, taskId=task_id, status_observed=task["status"],
                      receipt_sha256=receipts.digest(reply), scope_sha256=receipts.digest(final_scope))
    return _complete(value, task, findings)


def _read_matches(reply, task_id, value):
    task = reply.get("task")
    if "taskId" in reply and not business("receipts").identity(task_id, reply, "taskId"):
        return False
    return _linked(task, task_id, value) and task.get("status") in ("running", "done", "failed")


def _observation_mismatch(value):
    if value.get("startUnknown"):
        return _fail(value, "acceptance_unknown", "启动后仅回查原预览 ID；没有可验证的执行关联，不猜测任务号、不重发", "unknown")
    return _fail(value, "task_mismatch", "执行回执的任务号、原预览、范围、排除或 autoAdopt 不符")


async def observe(value, node):
    if value.get("outcome"):
        return value
    confirmed = bool(value.get("taskId"))
    task_id = value.get("taskId") or value["previewTaskId"]
    deadline = monotonic() + MAX_OBSERVE_SECONDS
    last_error = None
    receipts = business("receipts")
    while monotonic() < deadline:
        try:
            reply = await _invoke(TASK, {"taskId": task_id})
        except Exception as error:
            last_error = _dependency(error)
            if not confirmed or isinstance(error, (receipts.Refusal, Rejected, NotSent)) or monotonic() + POLL_SECONDS >= deadline:
                break
            await sleep(POLL_SECONDS)
            continue
        if not _read_matches(reply, task_id, value):
            return _observation_mismatch(value)
        if not confirmed:
            await _checkpoint(node, "recovered", previewTaskId=value["previewTaskId"], taskId=task_id, receipt_sha256=receipts.digest(reply))
            confirmed = True
        last_error = None
        if reply["task"]["status"] != "running":
            return await _finish({**value, "taskId": task_id}, node, reply)
        if monotonic() + POLL_SECONDS >= deadline:
            return _fail({**value, "taskId": task_id}, "terminal_not_confirmed", "执行仍在运行；没有终态候选，不重发", "unknown")
        await sleep(POLL_SECONDS)
    code = "acceptance_unknown" if value.get("startUnknown") else "terminal_not_confirmed"
    detail = last_error or value.get("startDiagnostic") or "原执行终态未取得"
    return _fail(value, code, f"连接={CONNECTION}；操作={TASK}；{detail}；只允许查原任务，不重发", "unknown")


def _task_ids(value):
    return {key: value[key] for key in ("taskId", "previewTaskId") if value.get(key)}


def _dispatch(value):
    if value.get("taskId") or value["facts"].get("connectivity") is not None:
        return "accepted"
    if value.get("startUnknown"):
        return "unknown"
    if value.get("code") == "soc_rejected":
        return "rejected"
    if value.get("code") == "not_sent" or value.get("previewTaskId"):
        return "not_sent"
    return "unknown"


def result(value):
    status = value.get("outcome", "unknown")
    task_ids = _task_ids(value)
    summary = {"operation": _private().get("operation"), "dispatch": _dispatch(value)}
    if value.get("reason") or status != "completed":
        summary["reason"] = value.get("reason", "未取得完整终态")
    if value.get("code"):
        summary["code"] = value["code"]
    return {"status": status, "complete": status == "completed", "summary": {**summary, **task_ids},
            "facts": value["facts"], "ranges": value["ranges"], "excluded_ranges": value["excluded_ranges"], **task_ids}


def artifacts(value, _config, context):
    run_id = context.get("runId")
    if not run_id or value.get("run_id") != run_id:
        raise ValueError("产物必须属于同一个原生 Run")
    summary = value["summary"]
    completion = {"status": value["status"], "complete": value["complete"], "gap": summary.get("reason")}
    if summary.get("code"):
        completion["code"] = summary["code"]
    completion.update({key: summary[key] for key in ("operation", "dispatch")})
    body = {"schema_version": "asset-discovery/v1", "run_id": run_id, "ranges": value["ranges"],
            "excluded_ranges": value["excluded_ranges"], "autoAdopt": False, **_task_ids(value),
            "facts": value["facts"], "completion": completion}
    return [{"id": "discovery", "filename": "discovery.json", "contentType": "application/json",
             "body": business("receipts").dump(body)}]
