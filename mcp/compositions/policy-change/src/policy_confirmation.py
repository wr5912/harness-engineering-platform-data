"""保存已核实的策略预览并在执行时恢复同一份请求。"""

import json
import time

from hep_lfx import business, current_run, input_artifact, once, stage_artifact


ARTIFACT = "policy-preview"
COMPOSITION = "policy-change"
EXPIRY_MS = 120_000
MAX_DISPLAY_CHARS = 12_000
RISK_FIELDS = ("status", "reason", "conflicts", "positionHints", "unanalyzed", "policyBehaviors", "perDevice")


def now_ms():
    return time.time_ns() // 1_000_000


def facts(report):
    return {key: report[key] for key in RISK_FIELDS if key in report}


def source_binding(run):
    connections = run["config"].get("connections") or {}
    fingerprints = run["shared"].get("connection_fingerprints") or {}
    if not connections or not all(isinstance(fingerprints.get(name), str) and fingerprints[name]
                                  for name in connections.values()):
        return None
    return fingerprints


def draft_items(value):
    if value.get("taskId"):
        changes = business("policy_soc").object_of(value.get("detail")).get("changes")
        report = value.get("precheck")
        if not isinstance(changes, list) or not changes or not isinstance(report, dict) or not report:
            return []
        if not all(isinstance(change, dict) for change in changes):
            return []
        return [{"changes": changes, "precheck": facts(report)}]

    items = []
    for item in value.get("items", []):
        preview = item.get("preview", {})
        check, decision = preview.get("precheck"), preview.get("submissionDecision")
        if (item.get("status") != "ready" or not isinstance(check, dict) or not check
                or not isinstance(decision, dict) or not decision):
            return []
        items.append({"change": item["change"], "executionPlan": preview["renderedCommand"],
                      "precheck": facts(check), "submissionDecision": facts(decision)})
    return items


async def freeze(value):
    """从 SOC 实际回执生成一份可供用户核对的冻结草案。"""
    run = current_run.get()
    config = run["config"]
    fingerprint = value.get("dispatchPreviewFingerprint")
    sources = source_binding(run)
    if not run.get("caller_binding") or not config.get("flowDigest") or not sources or not fingerprint or value.get("stage") not in {
            "preview", "existing", "risk-confirmation-required"}:
        return {}
    items = draft_items(value)
    if not items:
        return {}
    risk = value.get("riskReview") or {}
    scope = {key: value[key] for key in ("name", "changeReason", "taskId") if key in value}
    draft = {**scope, "items": items, "requiresRiskAcceptance": risk.get("required") is True}
    if len(json.dumps(draft, ensure_ascii=False, indent=2)) > MAX_DISPLAY_CHARS:
        return {}
    if draft["requiresRiskAcceptance"] and not risk.get("fingerprint"):
        return {}
    created_at = now_ms()
    snapshot = {
        "schema": 1, "run_id": run["run_id"], "caller": run["caller_binding"], "created_at": created_at,
        "version": config["flowDigest"], "sources": sources,
        "request": run["input"], "dispatch": fingerprint, "acl": value.get("aclPreviewFingerprint"),
        "risk": risk.get("fingerprint"), "draft": draft,
    }
    await stage_artifact({"id": ARTIFACT, "filename": "policy-preview.json", "contentType": "application/json",
                          "internal": True, "body": json.dumps(snapshot, ensure_ascii=False)})
    return {"approvalPreview": draft, "approvalExpiresAt": created_at + EXPIRY_MS}


def unavailable(run_id, message):
    return {"stop": "apply", "proceed": False, "stage": "preview-confirmation-required",
            "previewRunId": run_id, "message": message}


def valid_binding(snapshot, run, run_id):
    approved = run.get("native_approval_at")
    since = snapshot.get("created_at")
    return (
        snapshot.get("schema") == 1 and snapshot.get("run_id") == run_id
        and snapshot.get("caller") == run["caller_binding"]
        and snapshot.get("version") == run["config"].get("flowDigest")
        and bool(snapshot.get("sources")) and snapshot["sources"] == source_binding(run)
        and type(approved) is int and type(since) is int
        and since <= approved <= now_ms() < since + EXPIRY_MS
    )


async def restore(value):
    run = current_run.get()
    run_id = value.get("run_id")
    if not run.get("caller_binding") or not run.get("native_approval_at"):
        return unavailable(run_id, "没有当前工具调用的 DSH 原生批准，未写入")
    try:
        artifact = await input_artifact(COMPOSITION, ARTIFACT, run_id)
        snapshot = json.loads(artifact["body"])
        if not valid_binding(snapshot, run, run_id):
            return unavailable(run_id, "原预览已过期，或用户、会话、实例、版本及服务来源已变化")
        original = snapshot["request"]
        if original.get("stop") != "preview" or not snapshot.get("dispatch"):
            return unavailable(run_id, "原运行没有可执行的真实预览")
    except (KeyError, TypeError, ValueError, RuntimeError):
        return unavailable(run_id, "无法读取当前会话的原冻结预览")
    request = {**original, "stop": "apply", "previewRunId": run_id, "dispatchPreviewFingerprint": snapshot["dispatch"]}
    if snapshot["acl"]:
        request["aclPreviewFingerprint"] = snapshot["acl"]
    if snapshot["risk"]:
        request["riskAck"] = {
            "fingerprint": snapshot["risk"],
            "reason": "用户已在 DSH 原生审批面板核对当前策略、风险和服务账号的执行范围并允许一次。",
        }
    return request


async def claim(value):
    preview_run = value["previewRunId"]
    run_id = current_run.get()["run_id"]

    async def consume():
        return {"previewRunId": preview_run}

    receipt = await once(f"preview:{preview_run}", consume)
    if receipt.get("state") == "responded" and receipt.get("runId") == run_id:
        return value
    return {
        "stop": "apply", "previewRunId": preview_run, "proceed": False, "stage": "apply-already-claimed",
        **({"applyRunId": receipt["runId"]} if receipt.get("runId") else {}),
        "message": "原预览已有执行记录或状态未知，请查原执行 Run",
    }
