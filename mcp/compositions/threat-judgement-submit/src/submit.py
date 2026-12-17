"""从原会话冻结记录恢复研判，经核对后一次性保存相同研判号。"""

import copy
import hashlib
import json
import re

from hep_lfx import business, current_run, input_artifact, once, stage_artifact


CONTENT_TYPE = "text/html; charset=utf-8"
FAILURE_NOTE = {
    "NoContributingAlerts": "SOC 事件详情缺少贡献告警编号", "NoResolvedAlerts": "SOC 未返回与本案贡献告警编号匹配的告警详情",
    "IncidentReadUnconfirmed": "SOC 未返回可核实的本案事件详情", "InvalidEvidenceTime": "SOC 告警与事件缺少可用于检索的有效时间",
    "MissingThreatType": "SOC 告警与事件均缺少威胁分类", "TooManyAnchorEntities": "事件实体超出本次可核验的取证范围",
    "BasicEvidenceUnavailable": "无法从已取得的 SOC 数据建立本案基础取证", "FrozenEvidenceUnavailable": "取证编排无法生成满足同案校验的冻结快照",
    "NoValidJudgement": "未形成通过校验的研判结论", "ModelUnavailable": "模型未返回可提交的研判结论",
}


def info(state):
    incident = state["incident"]
    return {"run_id": current_run.get()["run_id"], "incident_id": incident["incident_id"], "prepare_run_id": incident["run_id"]}


async def restored_outcome(value, snapshot):
    refs = business("references")
    run = current_run.get()
    outcome = copy.deepcopy(value["outcome"])
    if outcome["kind"] == "repair_v2":
        artifact = await input_artifact("threat-judgement-submit", refs.REPAIR_ID, outcome["failed_run_id"])
        saved = json.loads(artifact["body"])
        patch = outcome["patch"]
        if (saved["prepare_run_id"] != value["run_id"] or saved["evidence_sha256"] != snapshot["run"]["input_sha256"]
                or patch.keys() != {saved["field"]}):
            raise ValueError("修正参数必须匹配同案原提交及其校验回执")

        async def acknowledge():
            return True

        receipt = await once(f'repair:{outcome["failed_run_id"]}', acknowledge)
        if receipt.get("state") != "responded" or receipt.get("runId") != run["run_id"]:
            raise ValueError("这次校验失败已受理修正，请回查原提交运行")
        outcome["decision"] = patch["decision"] if saved["field"] == "decision" else {**saved["decision"], **patch}
        outcome["suggestions"] = saved.get("suggestions")
    if outcome.get("suggestions") is not None:
        outcome["suggestions"]["incident_id"] = snapshot["run"]["incident_id"]
    return outcome


async def load_snapshot(value, node):
    run = current_run.get()
    if run.get("session_scoped") is not True:
        raise ValueError("提交研判需要原取证会话权限")
    refs = business("references")
    soc = business("soc")
    records = business("records")
    artifact = await input_artifact(refs.EVIDENCE_SOURCE, refs.SNAPSHOT_ID, value["run_id"])
    snapshot = json.loads(artifact["body"])
    source = records.object_value(snapshot.get("fingerprints"))
    snapshot_run = records.object_value(snapshot.get("run"))
    if (snapshot.get("contract") != 1 or snapshot.get("algorithm") not in refs.COMPATIBLE
            or snapshot_run.get("run_id") != value["run_id"] or not snapshot_run.get("judgement_id")
            or any(source.get(soc.connection(run["config"], alias)) != run["shared"]["fingerprints"].get(soc.connection(run["config"], alias))
                   for alias in soc.ALIASES)):
        raise ValueError("冻结证据、算法或 SOC 来源不匹配，请核对原运行")
    outcome = await restored_outcome(value, snapshot)
    incident = {**snapshot_run, "phase": "write", "claim_status": "claimed", "writes": set()}
    refs.case_store(incident, snapshot=snapshot, outcome=outcome)
    return await refs.receipt(node, "snapshot_loaded", incident)


def describe_invalid(error, outcome):
    message = str(error) or "请核对本案证据引用"
    decision = outcome.get("decision") or {}
    if message.startswith("secondary_findings") and outcome["kind"] == "result_v2" and decision.get("verdict") == "真实告警":
        message += "。若同案证据能直接支持该发现，请按回执修正，不必删除发现。若证据确实不足，撤回未证实的判断、保留已观察事实，并复核摘要和定性"
        if decision.get("primary_result") != "支持":
            message += "；原主张未获支持时，不可仅省略该发现后仍报真实告警"
    return message


async def validate(_value, node):
    refs = business("references")
    terminal = business("terminal")
    state = refs.case_store()
    incident, snapshot, outcome = (state[key] for key in ("incident", "snapshot", "outcome"))
    kind, route = outcome["kind"], snapshot["route"]
    try:
        if kind == "failure":
            if route not in ("full", "failure"):
                raise ValueError("本案已有冻结名单结论")
        elif kind == "fast":
            state["terminal"] = terminal.fast(snapshot)
        elif route != "full":
            raise ValueError("提交类型与本案冻结取证路径不符")
        else:
            validation = business("validation")
            frozen = validation.verify_frozen(snapshot)
            judgement, secondary = refs.restore(snapshot, outcome, frozen)
            result, checked = validation.validate(judgement, frozen, secondary)
            suggestions = validation.suggestions(snapshot, outcome, frozen, result)
            model = current_run.get().get("caller_model") or snapshot["run"].get("model")
            payload = {**snapshot["run"], "status": "completed", "route": "five_source", "model": model,
                       "llm_invoked": True, "reasoning": "business_agent", "result": result, "validation": checked}
            if suggestions is not None:
                payload["rule_suggestions"] = suggestions
            state["terminal"] = terminal.full(payload)
    except (ValueError, RuntimeError, TypeError, KeyError) as error:
        return {**await refs.receipt(node, "invalid", incident), "error": describe_invalid(error, outcome)}
    return await refs.receipt(node, "write", incident)


def repair_field(error):
    patterns = (
        ("decision", r"^(真实告警需要支持|primary_claim 与|secondary_findings|置信度偏低或取证不全|研判摘要或不确定性)"),
        ("actions", r"^(处置目标编号|recommended_actions)"),
        ("facts", r"^(事实重复引用|verified_facts)"),
        ("path", r"^(已观察路径|observed_path|attack chain contains)"),
        ("chain_support_refs", r"^攻击链支持证据"), ("next_steps", r"^possible_next_steps"),
        ("claims", r"^(key_claims|claim evidence)"), ("counter", r"^counter_evidence"),
    )
    return next((field for field, pattern in patterns if re.search(pattern, error)), None)


async def finish_invalid(value, node):
    refs = business("references")
    state = refs.case_store()
    outcome, snapshot = state["outcome"], state["snapshot"]
    field = repair_field(value["error"]) if outcome["kind"] == "result_v2" else None
    result = {**info(state), "status": "validation_failed", "complete": False, "error": value["error"]}
    if field is not None:
        saved = {"prepare_run_id": state["incident"]["run_id"], "evidence_sha256": snapshot["run"]["input_sha256"],
                 "field": field, "decision": outcome["decision"]}
        if "suggestions" in outcome:
            saved["suggestions"] = outcome["suggestions"]
        data = business("records").compact(saved)
        await stage_artifact(refs.artifact(refs.REPAIR_ID, "threat-judgement-repair.json", "application/json", data, internal=True))
        result["repair_field"] = field
    await refs.receipt(node, "validation_failed", state["incident"])
    return result


async def store_terminal(incident, operation, body, node):
    soc = business("soc")
    records = business("records")
    judgement = incident["judgement_id"]
    try:
        response = await soc.dependency(soc.request("correlate", operation, {"judgementId": judgement, "body": body}), incident, node)
    except (ValueError, RuntimeError):
        response = {"status": "error", "status_code": None, "error_type": "RuntimeError"}
    result = records.object_value(response.get("result"))
    status = "saved" if response["status"] == "success" else "failed" if result.get("code") else "unknown"
    storage = {"judgement_id": judgement, "attempts": 1, "status": status}
    if status == "saved":
        storage["replayed"] = records.field(result.get("data", result), "replayed") is True
    else:
        storage["error_type"] = response.get("error_type", "SocWriteError")
        if response.get("status_code"):
            storage["code"] = response["status_code"]
    return storage


async def finish_failure(state, node):
    incident, snapshot, outcome = (state[key] for key in ("incident", "snapshot", "outcome"))
    status = "model_failed" if snapshot["route"] == "full" else "evidence_failed"
    error_type = snapshot["run"].get("error_type", outcome["reason"]) if status == "evidence_failed" else outcome["reason"]
    run = {**snapshot["run"], "status": status, "error_type": error_type}
    payload = {"runId": incident["run_id"], "errorType": error_type, "error": f"{status}: {error_type}", "resultJson": run,
               "agentName": "threat-analysis"}
    if run.get("model"):
        payload["model"] = run["model"]
    summary = await store_terminal(incident, business("soc").FAIL, payload, node)
    message = {"saved": "已保存", "failed": "保存失败", "unknown": "结果未知，待核验"}[summary["status"]]
    label = FAILURE_NOTE.get(error_type, "模型研判失败" if status == "model_failed" else "取证数据不可用")
    markdown = (f"### 研判未完成\n\n{label}。当前没有可发布的正式结论，未生成正式摘要与报告。"
                f'\n\n事件编号：{incident["incident_id"]}\n\nSOC 失败状态回写：{message}\n')
    delivery = {"status": "not_generated", "markdown": markdown, "storage": {"summary": summary}}
    state["finished"] = {"result": {**run, "claim_status": "claimed", "delivery": delivery}}
    return summary["status"]


async def write(_value, node):
    refs = business("references")
    soc = business("soc")
    state = refs.case_store()
    incident, snapshot = state["incident"], state["snapshot"]
    alias = soc.connection(current_run.get()["config"], "correlate")
    payload = business("records").compact([snapshot["fingerprints"][alias], incident["judgement_id"]])
    key = hashlib.sha256(payload.encode()).hexdigest()

    async def submit_once():
        if state["outcome"]["kind"] == "failure":
            return await finish_failure(state, node)
        terminal = state.get("terminal")
        if terminal is None:
            raise ValueError("缺少已校验的研判正文")
        body = terminal["body"]
        result = body["resultJson"]
        html = body["reportHtml"]
        if (body["runId"] != incident["run_id"] or result["incident_id"] != incident["incident_id"]
                or result["run_id"] != incident["run_id"] or result["judgement_id"] != incident["judgement_id"]
                or result["status"] != "completed" or not isinstance(html, str) or not html or len(html.encode()) > 1024 * 1024):
            raise ValueError("回写正文与本案冻结身份或报告合同不符")
        summary = await store_terminal(incident, soc.UPDATE, body, node)
        done = business("terminal").finish(terminal, summary)
        if done["phase"] != "done" or done["result"]["run_id"] != incident["run_id"] or done["result"]["incident_id"] != incident["incident_id"]:
            raise ValueError("交付回执身份不符")
        state["finished"] = done
        return summary["status"]

    receipt = await once(key, submit_once)
    if "finished" in state:
        storage = state["finished"]["result"]["delivery"]["storage"]["summary"]["status"]
        return {**await refs.receipt(node, "deliver", incident), "storage": storage}
    status = "duplicate" if receipt.get("state") == "responded" and receipt.get("result") == "saved" else "unknown"
    result = {**await refs.receipt(node, "prior", incident), "status": status}
    if receipt.get("runId"):
        result["original_run_id"] = receipt["runId"]
    return result


async def finish_prior(value, node):
    refs = business("references")
    state = refs.case_store()
    await refs.receipt(node, value["status"], state["incident"])
    return {**info(state), "status": value["status"], "complete": False,
            **({"original_run_id": value["original_run_id"]} if value.get("original_run_id") else {})}


async def admit_report(incident, result, html):
    records = business("records")
    metadata = records.field(result, "delivery", "storage", "report")
    if records.field(metadata, "status") != "saved":
        return
    if not isinstance(html, str):
        result["report_status"] = "not_saved"
        return
    encoded = html.encode()
    run_id, incident_id = incident["run_id"], incident["incident_id"]
    id, filename = f"report-{run_id}", f"{incident_id}-{run_id}.html"
    digest = hashlib.sha256(encoded).hexdigest()
    if (metadata["file_name"] != filename or metadata["sha256"] != digest or metadata["size_bytes"] != len(encoded)
            or not 1 <= len(encoded) <= 1024 * 1024):
        result["report_status"] = "not_saved"
        return
    artifact = business("references").artifact(id, filename, CONTENT_TYPE, html)
    await stage_artifact(artifact)
    result["report"] = {key: value for key, value in artifact.items() if key != "body"}
    result["report"].update(bytes=len(encoded), sha256=digest)


async def deliver(_value, node):
    refs = business("references")
    soc = business("soc")
    state = refs.case_store()
    incident, finished, snapshot = (state[key] for key in ("incident", "finished", "snapshot"))
    verdict = finished["result"]
    await admit_report(incident, verdict, finished.get("report_html"))
    writeback = verdict["delivery"]["storage"]["summary"]
    status = writeback["status"]
    diagnostics = [f'- {row["source"]} / {row["operation"]}：{soc.failure_reason(row.get("error_type"), row.get("status_code"))}。'
                   for row in snapshot.get("read_failures", [])]
    if diagnostics:
        diagnostics.insert(0, "**SOC 取证缺口**（结论以已核实来源为限）" if verdict["status"] == "completed"
                           else "**SOC 取证缺口**（本案未形成正式结论）")
    if status in ("failed", "unknown"):
        result_type = "研判结果" if verdict["status"] == "completed" else "失败状态"
        reason = soc.failure_reason(writeback.get("error_type"), writeback.get("code"))
        note = "SOC 是否已保存待核验，请按事件编号查看 SOC 记录。" if status == "unknown" else "本次回写被拒，请按事件编号查看 SOC 记录。"
        diagnostics.append(f"**SOC {result_type}回写**：{reason}。{note}")
    if diagnostics:
        verdict["delivery"]["markdown"] = "\n\n".join(filter(None, (verdict["delivery"].get("markdown"), "\n".join(diagnostics))))
    checked = (verdict.get("validation") or {}).get("status")
    complete = verdict["status"] == "completed" and checked != "failed" and status == "saved" and bool(verdict.get("report"))
    outcome = "completed" if complete else "unknown" if status == "unknown" else "partial" if verdict["status"] == "completed" else "failed"
    await refs.receipt(node, outcome, incident)
    return {**info(state), "status": outcome, "complete": complete,
            "counts": {"total": 1, "completed": int(complete), "unknown": int(outcome == "unknown")},
            "summary": {"text": "以本案校验、SOC 回写状态及报告为准。"},
            "results": [{key: value for key, value in verdict.items() if key != "result"}],
            "source": {"sha256": snapshot.get("algorithm", refs.ALGORITHM)}}
