"""核对同一事件的可见研判记录，读取并保存对应报告原文。"""

import asyncio
import hashlib
import json
import re

from hep_lfx import McpInvocationError, current_run, describe_operation, invoke, stage_artifact


CONNECTION = "ai-soc-correlate"
LIST = "get_correlate_incident_judgements"
REPORT = "get_correlate_incident_judgement_report"
ARTIFACT = "report"
FILENAME = "threat-judgement-report.html"
CONTENT_TYPE = "text/html; charset=utf-8"
MAX_HTML_BYTES = 1024 * 1024
INCIDENT = re.compile(r"INC-[0-9]{8}-[0-9]{6}")
JUDGEMENT = re.compile(r"[^\s\x00-\x1f\x7f/\\?#%]+")
HTML = re.compile(r"^\s*(?:<!doctype\s+html|<html)(?=[\s>])", re.IGNORECASE)
LIST_FIELDS = ("records", "rows", "list")
IDENTITIES = ("incident_id", "judgement_id")


class Refusal(ValueError):
    def __init__(self, stage, code, reason, status="failed", **details):
        super().__init__(reason)
        self.status = status
        self.summary = {"stage": stage, "code": code, "reason": reason, **details}


def path_identity(value):
    return (isinstance(value, str) and 1 <= len(value) <= 256 and value not in (".", "..")
            and JUDGEMENT.fullmatch(value) is not None and not any(0xD800 <= ord(char) <= 0xDFFF for char in value))


def input_identity(value):
    if (not isinstance(value, dict) or set(value) != set(IDENTITIES) or not isinstance(value["incident_id"], str)
            or INCIDENT.fullmatch(value["incident_id"]) is None or not path_identity(value["judgement_id"])):
        raise ValueError("需要 INC-YYYYMMDD-NNNNNN 事件号及该事件记录中的原始字符串研判号")
    return {key: value[key] for key in IDENTITIES}


def connection(config):
    if config.get("readonly") is not True or config.get("connections") != {"correlate": CONNECTION}:
        raise ValueError("仅支持已登记的 ai-soc-correlate 只读连接")
    return CONNECTION


def prepare(value, config, context):
    requested = input_identity(value)
    expected = context["connection_fingerprints"].get(connection(config))
    if not isinstance(expected, str) or not expected:
        raise ValueError("没有可核对的已登记连接指纹")
    return {"scope": {"requested": requested}}


def dependency_failure(error, stage):
    if isinstance(error, Refusal):
        return error
    if isinstance(error, asyncio.TimeoutError) or isinstance(error, McpInvocationError) and error.name == "TimeoutError":
        return Refusal(stage, "timeout", "请求超时；未重试")
    details = {}
    if isinstance(error, McpInvocationError):
        if error.stage == "configuration" and error.code == "connection_changed":
            return Refusal("configuration", "connection_changed", "已登记连接目标变化；未切换", "blocked")
        if stage == "discovery" and error.stage == "configuration" and error.outcome == "not_dispatched":
            return Refusal("discovery", "readonly_unverified", "当前目录的 GET、字符串参数或连接指纹与合同不一致", "blocked")
        if error.stage in ("discovery", "configuration", "decode"):
            stage = error.stage
        if type(error.status) is int and 100 <= error.status <= 599:
            details["dispatch_status"] = error.status
    if stage == "discovery":
        reason = "未能发现可用的只读接口"
    elif details.get("dispatch_status") in (401, 403):
        reason = "接口调度拒绝访问"
    elif stage == "decode":
        reason = "接口响应未通过解析"
    else:
        reason = "已登记连接未返回可用回执"
    return Refusal(stage, "dependency_failure", reason, **details)


def receipt_text(reply, media_type, *, allow_tool_text=False):
    if not isinstance(reply, dict):
        raise Refusal("decode", "unexpected_receipt", "未取得可核对的文本资源回执")
    if reply.get("isError") is True or reply.get("ok") is False:
        raise Refusal("invocation", "upstream_error", "上游调度返回错误回执")
    if reply.get("_truncated") is True:
        raise Refusal("decode", "receipt_truncated", "上游回执被截断，不能核对原件")
    resource = "contents" in reply
    items = reply.get("contents" if resource else "content") if resource or allow_tool_text else None
    if isinstance(items, list) and len(items) == 1 and isinstance(items[0], dict):
        item = items[0]
        text, uri, mime = item.get("text"), item.get("uri"), item.get("mimeType")
        valid_type = (isinstance(uri, str) and bool(uri) and isinstance(mime, str) and mime.strip().lower() == media_type
                      if resource else item.get("type") == "text")
        if isinstance(text, str) and valid_type:
            return text
    raise Refusal("decode", "unexpected_receipt", f"回执没有唯一的 {media_type} 文本内容")


def business_data(body):
    if not isinstance(body, dict):
        return body
    if "code" not in body:
        if "data" in body:
            raise Refusal("decode", "unexpected_list", "业务数据包装没有明确的成功码")
        return body
    value = body["code"]
    if type(value) in (int, float, str) and value in (0, 200, "0", "200"):
        if "data" in body and any(key in body for key in LIST_FIELDS):
            raise Refusal("decode", "unexpected_list", "业务包装同时包含两个列表位置，无法唯一核对")
        return body.get("data", body)
    code = str(value) if type(value) in (int, float, str) else ""
    details = {"business_code": code} if re.fullmatch(r"-?[0-9]{1,6}", code) else {}
    raise Refusal("decode", "soc_rejected", "SOC 业务回执未成功", **details)


def record_rows(data):
    if isinstance(data, list):
        return data
    if isinstance(data, dict):
        names = [key for key in LIST_FIELDS if key in data]
        if len(names) == 1 and isinstance(data[names[0]], list):
            return data[names[0]]
    raise Refusal("decode", "unexpected_list", "事件研判列表缺少唯一可核对的数组")


def assert_incident(row, expected):
    if "incidentId" in row and row["incidentId"] != expected:
        raise Refusal("verification", "incident_mismatch", "记录回执事件号与请求不一致", "blocked")


def verify_list_scope(scope, incident, size):
    if not isinstance(scope, dict):
        return
    if scope.get("ok") is False or scope.get("success") is False or scope.get("isError") is True:
        raise Refusal("decode", "soc_rejected", "SOC 业务回执未成功")
    assert_incident(scope, incident)
    has_more = any(key in scope and scope[key] is not False for key in ("_truncated", "truncated", "hasNext", "hasMore"))
    next_cursor = scope.get("nextCursor") not in (None, "")
    total = scope.get("total")
    if has_more or next_cursor or ("total" in scope and (type(total) not in (int, float) or total != size)):
        raise Refusal("verification", "list_incomplete", "列表有续页、截断或数量矛盾；当前接口未声明分页参数", "blocked")


def matching_record(rows, value):
    ids, matched = set(), None
    for row in rows:
        if not isinstance(row, dict) or not path_identity(row.get("judgementId")):
            raise Refusal("decode", "invalid_record_id", "列表记录缺少原始字符串研判号")
        assert_incident(row, value["incident_id"])
        identity = row["judgementId"]
        if identity in ids:
            raise Refusal("verification", "ambiguous_record", "列表中研判号重复，不能唯一核对", "blocked")
        ids.add(identity)
        if identity == value["judgement_id"]:
            matched = row
    if matched is None:
        raise Refusal("verification", "not_visible_in_list", "该事件本次返回的可见列表未匹配此研判号", "not_found")
    return matched


def reject_non_json(_value):
    raise ValueError("无效 JSON 常量")


def verify_records(reply, value):
    text = receipt_text(reply, "application/json", allow_tool_text=True)
    try:
        body = json.loads(text, parse_constant=reject_non_json)
    except ValueError as error:
        raise Refusal("decode", "invalid_json", "事件研判列表不是有效 JSON") from error
    data = business_data(body)
    rows = record_rows(data)
    verify_list_scope(body, value["incident_id"], len(rows))
    if data is not body:
        verify_list_scope(data, value["incident_id"], len(rows))
    size = matching_record(rows, value).get("reportBytes")
    if size is None:
        return None
    if type(size) not in (int, float) or not 0 <= size < 2**53 or size != int(size):
        raise Refusal("verification", "invalid_report_size", "同一研判记录的报告字节数无效", "blocked")
    if size == 0:
        raise Refusal("verification", "no_saved_report", "该研判记录的报告字节数为零；未读取正文", "not_found")
    if size > MAX_HTML_BYTES:
        raise Refusal("verification", "report_too_large", "记录中的报告超过允许的字节上限；未读取正文", "blocked")
    return int(size)


def report_body(reply, recorded_bytes):
    text = receipt_text(reply, "text/html")
    try:
        encoded = text.encode("utf-8")
    except UnicodeEncodeError as error:
        raise Refusal("decode", "unexpected_html", "回执正文不是可归档的 HTML 文档") from error
    if len(encoded) > MAX_HTML_BYTES:
        raise Refusal("decode", "report_too_large", f"报告超过 {MAX_HTML_BYTES} 个 UTF-8 字节；不截断保存")
    if HTML.match(text) is None:
        raise Refusal("decode", "unexpected_html", "回执正文不是可归档的 HTML 文档")
    if recorded_bytes is not None and len(encoded) != recorded_bytes:
        raise Refusal("verification", "report_size_mismatch", "取回的 HTML 字节数与同一研判记录不一致；未归档", "blocked")
    meta = {"artifact_id": ARTIFACT, "filename": FILENAME, "content_type": CONTENT_TYPE,
            "bytes": len(encoded), "sha256": hashlib.sha256(encoded).hexdigest()}
    if recorded_bytes is not None:
        meta["soc_report_bytes"] = recorded_bytes
    return {"id": ARTIFACT, "filename": FILENAME, "contentType": CONTENT_TYPE, "body": text}, meta


def assert_read_contract(description, operation, key, expected):
    schema = description.get("inputSchema") if isinstance(description, dict) else None
    fields = schema.get("properties") if isinstance(schema, dict) else None
    field = fields.get(key) if isinstance(fields, dict) else None
    if (schema is None or not isinstance(schema, dict) or schema.get("type") != "object"
            or schema.get("additionalProperties") is not False or schema.get("required") != [key]
            or not isinstance(field, dict) or set(fields) != {key} or field.get("type") != "string"
            or description.get("readonly") is not True or description.get("fingerprint") != expected
            or description.get("connection") != CONNECTION or description.get("operation") != operation):
        raise Refusal("discovery", "readonly_unverified", "当前目录的 GET、字符串参数或连接指纹与合同不一致", "blocked")


async def read(operation, key, value):
    run = current_run.get()
    stage = "configuration"

    async def call():
        nonlocal stage
        connection(run["config"])
        expected = run["shared"]["connection_fingerprints"].get(CONNECTION)
        if not expected:
            raise Refusal(stage, "connection_changed", "已登记连接目标变化；未切换", "blocked")
        stage = "discovery"
        assert_read_contract(await describe_operation(CONNECTION, operation), operation, key, expected)
        stage = "invocation"
        return await invoke(CONNECTION, operation, {key: value}, timeout_ms=30_000)

    try:
        return await asyncio.wait_for(call(), timeout=30)
    except (ValueError, RuntimeError, asyncio.TimeoutError) as error:
        raise dependency_failure(error, stage) from error


def completed_result(state, outcome, summary, terminal):
    state.update(phase="done", terminal=terminal,
                 result={**state["input"], "run_id": state["run_id"], "status": outcome,
                         "complete": outcome == "completed", "summary": summary})


def failure(state, operation, error, terminal):
    completed_result(state, error.status, {"connection": CONNECTION, "operation": operation, **error.summary}, terminal)


async def verify(value):
    run = current_run.get()
    requested = input_identity(value)
    store = run["business_state"]
    if requested != run["shared"]["scope"]["requested"] or "history_report" in store:
        raise ValueError("流程输入与本次冻结范围不一致或已核对过")
    state = {"run_id": run["run_id"], "input": requested, "phase": "verifying"}
    store["history_report"] = state
    try:
        reply = await read(LIST, "incidentId", requested["incident_id"])
        state["recorded_bytes"] = verify_records(reply, requested)
    except Refusal as error:
        failure(state, LIST, error, "blocked")
        return {"branch": "blocked"}
    state["phase"] = "matched"
    return {"branch": "matched"}


def report_state(phase):
    run = current_run.get()
    state = run["business_state"].get("history_report")
    if (state is None or state["phase"] != phase or state["run_id"] != run["run_id"]
            or state["input"] != run["shared"]["scope"]["requested"]):
        raise ValueError("缺少同次报告查询状态；未读报告")
    return state


async def read_report(value):
    state = report_state("matched")
    if value.get("branch") != "matched":
        raise ValueError("同次运行没有已核对的事件研判记录；未读报告")
    state["phase"] = "reading"
    try:
        reply = await read(REPORT, "judgementId", state["input"]["judgement_id"])
        artifact, metadata = report_body(reply, state["recorded_bytes"])
    except Refusal as error:
        failure(state, REPORT, error, "read")
    else:
        await stage_artifact(artifact)
        completed_result(state, "completed", metadata, "read")
    return {"terminal": "read"}


def result(value, terminal):
    state = report_state("done")
    key = "terminal" if terminal == "read" else "branch"
    if value.get(key) != terminal or state["terminal"] != terminal:
        raise ValueError("缺少同次报告查询终态")
    return state["result"]
