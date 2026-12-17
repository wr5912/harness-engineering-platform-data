"""只读诊断的冻结对象、原回执及候选证据。"""

import copy
import json
import re
from datetime import datetime

from hep_lfx import McpInvocationError, business, checkpoint, current_run, describe_operation, invoke, progress, source_catalog

REQUEST_LIMIT = 48
ROUND_LIMIT = 24
STATES = ["confirmed", "supported", "refuted", "unknown", "conflict", "insufficient_capability"]
SENSITIVE = re.compile(r"password|passwd|token|api.?key|secret|private.?key|credential|authorization|cookie", re.I)
ZONE = re.compile(r"(?:Z|[+-]\d{2}:\d{2})$", re.I)


class ReadFailure(ValueError):
    pass


def now():
    return business("inspection_scope").now()


def time_of(value):
    if not isinstance(value, str) or "T" not in value or not ZONE.search(value):
        return None
    try:
        return datetime.fromisoformat(value.upper())
    except ValueError:
        return None


def diagnostic_time(value):
    start, end, fault = (time_of(value.get(key)) for key in ("from", "to", "faultStartedAt"))
    if "from" in value or "to" in value:
        if start is None or end is None or start >= end:
            raise ValueError("历史查询窗须同时提供带时区的 from/to，且起点早于终点")
    if value.get("faultStartedAt") is not None and fault is None:
        raise ValueError("故障起点须为有时区时间；未知可省略")
    return {"fault_started_at": value.get("faultStartedAt"),
            "query_window": {"from": value["from"], "to": value["to"]} if start is not None else None,
            "observation_requested_at": now(), "message": "查询边界、故障起点和实际观测时间分别保存。"}


def object_rows(value):
    return [entry for entry in value if isinstance(entry, dict)] if isinstance(value, list) else []


def redact(value, depth=0):
    if depth > 24:
        return "[结构过深已省略]"
    if isinstance(value, dict):
        return {key: "[已隐藏]" if SENSITIVE.search(key) else redact(entry, depth + 1) for key, entry in value.items()}
    if isinstance(value, list):
        return [redact(entry, depth + 1) for entry in value]
    if isinstance(value, str):
        if value.lstrip().startswith(("{", "[")):
            try:
                return json.dumps(redact(json.loads(value), depth + 1), ensure_ascii=False, separators=(",", ":"))
            except ValueError:
                pass
        value = re.sub(r"(?is)-----BEGIN [^-]*(?:PRIVATE KEY|SECRET)[^-]*-----.*?-----END [^-]+-----", "[已隐藏]", value)
        value = re.sub(r"(?i)(https?://)[^\s/@]+@", r"\1[已隐藏]@", value)
        value = re.sub(r"\b(?:github_pat_|ghp_)[A-Za-z0-9_]+\b", "[已隐藏]", value)
        value = re.sub(r"(?i)\b(Bearer|Basic)\s+[^\s\"'<>]+", r"\1 [已隐藏]", value)
        return re.sub(r"(?i)((?:password|passwd|token|api[_-]?key|secret|credential|cookie)\s*[:=]\s*)(?:\"[^\"\r\n]*\"|'[^'\r\n]*'|[^\s,;&<>]+)", r"\1[已隐藏]", value)
    return value


def integer(value):
    return type(value) is int and 0 <= value <= 2**53 - 1


def positive_id(value):
    return integer(value) and value > 0


def endpoint(value):
    legal = ("ip", "assetId", "assetType", "physicalVirtual", "managementObject")
    if not isinstance(value, dict) or set(value).difference(legal):
        raise ValueError("端点只接收已核的 IP 和选填身份字段")
    if not business("inspection_scope").valid_ip(value.get("ip")) or ("assetId" in value and not positive_id(value["assetId"])):
        raise ValueError("端点须为有效 IP 及可选正整数 assetId，域名不猜 IP")
    return value


def prepared(value, kind, rules):
    return {"input": copy.deepcopy(value), "scope": {"requested": copy.deepcopy(value), "time": diagnostic_time(value),
            "frozen_at": now(), "playbook": kind, "candidate_states": STATES}, "assets": {}, "facts": {}, "receipts": {},
            "request_count": 0, "evidence_sequence": 0, "rounds": [], "authentication_blocker": None,
            "causes": [candidate(rule, [], "") for rule in rules],
            "diagnostic_loop": {"round": 0, "round_limit": ROUND_LIMIT, "attempts": {}, "proposals": [],
                                "pending": None, "staged": [], "stop_reason": None}}


def payload(value):
    return value.get("data", value) if isinstance(value, dict) else value


def rows(value):
    current = payload(value)
    if isinstance(current, list):
        return current
    for key in ("rows", "items", "records", "list", "members"):
        if isinstance(current, dict) and isinstance(current.get(key), list):
            return current[key]
    raise ReadFailure("上游未提供可核对的列表")


def error_fields(error):
    detail = {"error": str(redact(str(error)))[:1000], "response_received": False, "dispatch_outcome": "unknown"}
    if isinstance(error, McpInvocationError):
        detail.update(http_status=error.http_status, mcp_status=error.status, stage=error.stage,
                      error_code=error.transport_code or error.code, dispatch_outcome=error.outcome,
                      attempted=error.outcome != "not_dispatched", response_received=error.http_status is not None)
    return detail


class DiagnosticRun:
    def __init__(self, node, operations):
        current = current_run.get()
        self.run_id = current["run_id"]
        self.node = node
        self.node_id = current.get("node_root", "root") + "/" + node
        self.shared = current["shared"]
        self.config = current["config"]
        self.loop = self.shared["diagnostic_loop"]
        self.operations = operations
        self.read_sequence = 0
        self.described = current["business_state"].setdefault("diagnostic_contracts", {})

    async def save(self, *keys):
        await checkpoint({key: self.shared[key] for key in keys})

    async def read_contract(self, alias, operation):
        selected = self.operations.get(alias, {}).get(operation)
        connection = self.config.get("connections", {}).get(alias)
        if not connection or not selected:
            raise ReadFailure("操作不在本次冻结的只读取证目录")
        if connection in self.loop.get("denied_sources", []):
            raise ReadFailure("本次已保留该来源拒绝回执，未重试")
        item = (connection, operation)
        if item in self.described:
            return connection
        if selected == "GET":
            await describe_operation(connection, operation)
        else:
            await self._approved_query(connection, operation, selected)
        self.described[item] = True
        return connection

    async def _approved_query(self, connection, operation, selected):
        # 旧阶段 A 固定 POST 只检索已有的一条目标侧证据，调用方负责冻结事件字段和对象。
        if (connection, operation, selected) != ("ai-soc-event", "search_event_evidence", "/event/evidence/search"):
            raise ReadFailure("未获本组合批准的旧版只读查询入口")
        catalog = await source_catalog(connection, [operation])
        if len(catalog) != 1:
            raise ReadFailure("旧版目标侧只读查询缺少唯一的操作合同")
        [entry] = catalog
        if entry["httpOperation"] != {"method": "POST", "path": selected}:
            raise ReadFailure("旧版目标侧只读查询合同发生变化")

    async def read(self, alias, operation, arguments, receipts, project=None):
        self.read_sequence += 1
        identity = f'{self.node_id}:round:{self.loop["round"]}:receipt:{self.read_sequence}'
        receipt = {"id": identity, "serverId": self.config.get("connections", {}).get(alias), "operation": operation,
                   "arguments": redact(arguments), "started_at": now(), "attempted": False, "response_received": False}
        raw, reply, failure = None, None, None
        try:
            connection = await self.read_contract(alias, operation)
            if self.shared["request_count"] >= REQUEST_LIMIT:
                raise ReadFailure("本次只读请求预算已到限")
        except (McpInvocationError, ReadFailure) as error:
            receipt.update(error_fields(error), attempted=False, dispatch_outcome="not_dispatched")
            failure = error
        if failure is None:
            self.shared["request_count"] += 1
            await self.save("request_count")
            try:
                receipt["attempted"] = True
                raw = await invoke(connection, operation, arguments, timeout_ms=30_000)
                receipt["response_received"] = True
                reply = business("inspection_scope").decode_receipt(raw)
            except (McpInvocationError, ValueError) as error:
                receipt.update({key: value for key, value in error_fields(error).items() if key != "response_received" or raw is None})
                failure = error
        await self._record_receipt(receipt, raw, receipts, project(reply) if project and reply is not None else None)
        if failure is not None:
            raise ReadFailure(receipt["error"]) from failure
        return reply

    async def _record_receipt(self, receipt, raw, receipts, projected):
        received = now()
        receipt.update(received_at=received, finished_at=received, raw=redact(raw if projected is None else projected))
        if isinstance(raw, dict):
            status = (raw.get("_meta") or {}).get("io.deepseek.dsh/openapi-response", {}).get("status")
            if type(status) is int:
                receipt["http_status"] = status
        receipts.append(receipt)
        saved = self.shared["receipts"]
        saved[receipt["id"]] = receipt
        await checkpoint({"receipts": {receipt["id"]: receipt}})
        await progress(self.node, status="running", result={"kind": "fault-evidence", "raw_receipts": receipts})

    def evidence(self, check, status, fields, receipts=()):
        self.shared["evidence_sequence"] += 1
        identity = f'{self.run_id}:{self.node_id}:{self.shared["evidence_sequence"]}'
        attempts = [item for item in receipts if item.get("attempted")]
        responded = any(item.get("response_received") for item in attempts)
        failed = any(item.get("error") for item in attempts)
        times = [item.get("observedAt") for item in object_rows(fields.get("source_observations"))]
        times = [value for value in [fields.get("observed_at"), *times] if time_of(value) is not None]
        observed = times[0] if len(set(times)) == 1 else None
        services = list(dict.fromkeys(item["serverId"] for item in attempts))
        return {**redact(fields), "id": identity, "node_id": self.node_id, "run_id": self.run_id,
                "check": check, "status": status, "recorded_at": now(), "observed_at": observed,
                "source_timezone": ZONE.search(observed)[0] if observed else "unknown",
                "business_result": "inconclusive", "executed": True if responded else (None if attempts else False),
                "execution_status": "failed" if failed else "completed" if responded else "unknown" if attempts else "not_executed",
                "execution_point": {"kind": "SOC_READONLY" if attempts else "PLATFORM_ANALYSIS", "services": services},
                "evidence_sources": [{"source_id": item["serverId"], "name": item["operation"], "id": item["id"]}
                                     for item in attempts if item.get("response_received")],
                "raw_receipt_refs": [{"run_id": self.run_id, "node_id": self.node_id, "receipt_id": item["id"]} for item in receipts],
                "request_attempts": [request_attempt(item) for item in receipts], "gaps": fields.get("gaps", []),
                "atoms": object_rows(fields.get("atoms"))}


def request_attempt(receipt):
    status = "not_executed" if not receipt["attempted"] else "failed" if receipt.get("error") else "completed" if receipt["response_received"] else "unknown"
    return {"status": status, "id": receipt["id"], "source_id": receipt["serverId"], "name": receipt["operation"],
            **{key: receipt[key] for key in ("attempted", "response_received", "error", "http_status", "mcp_status", "stage", "error_code") if key in receipt}}


async def asset_pages(context, selector, receipts, include_units=False):
    candidates, ids, total, page_num = [], set(), None, 1
    while True:
        arguments = {"ip": selector["ip"], "pageNum": page_num, "pageSize": 100}
        if include_units:
            arguments["includeUnits"] = True
        reply = await context.read("master", "list_soc_asset", arguments, receipts)
        page, data = rows(reply), payload(reply)
        current = reply.get("total", data.get("total") if isinstance(data, dict) else None)
        if any(isinstance(item, dict) and (item.get("truncated") is True or item.get("total", current) != current) for item in (reply, data)):
            raise ReadFailure("资产分页已截断或总数冲突")
        if not integer(current) or total is not None and current != total:
            raise ReadFailure("资产分页总数缺失或变化，未截断或默选")
        total = current
        for item in page:
            asset_id = item.get("assetId") if isinstance(item, dict) else None
            if not positive_id(asset_id) or asset_id in ids:
                raise ReadFailure("资产分页身份缺失或重复")
            ids.add(asset_id)
            candidates.append(item)
        if len(candidates) == total:
            return candidates
        if len(candidates) > total or not page:
            raise ReadFailure("资产分页无进展或不完整")
        page_num += 1


async def locate(context, selector, receipts):
    return [item for item in await asset_pages(context, selector, receipts) if item.get("ip") == selector["ip"]
            and ("assetId" not in selector or item["assetId"] == selector["assetId"])]


def atom(receipt, index, object_id, predicate, value, observed, source):
    return {"id": f'{receipt["id"]}:atom:{index}', "object_id": object_id, "predicate": predicate, "value": value,
            "observed_at": observed, "applicability": "applicable", "result": "observed", "provenance_verified": True,
            "receipt_id": receipt["id"], "source_id": source, "transport_source_id": receipt["serverId"]}


def normalize_atoms(value, receipt, object_id, endpoint_ip=None, port=None, protocol=None):
    source = value.get("evidence") or value
    rows = object_rows(source.get("items")) if isinstance(source, dict) else []
    result = []
    for index, row in enumerate(rows):
        identity = row.get("objectId") == object_id if endpoint_ip is None else row.get("ip") == endpoint_ip
        if not identity or port is not None and row.get("port") != port or protocol and row.get("protocol") != protocol:
            continue
        if row.get("validity") != "VALID" or row.get("applicability") != "applicable" or time_of(row.get("observedAt")) is None:
            continue
        if not isinstance(row.get("predicate"), str) or not row.get("sourceId") or "value" not in row:
            continue
        result.append(atom(receipt, index, object_id, row["predicate"], row["value"], row["observedAt"], row["sourceId"]))
    return result


def matching(criterion, row):
    predicate, expected = criterion
    return row["predicate"] == predicate and type(row["value"]) is type(expected) and row["value"] == expected


def bounded_atoms(atoms, object_id, cause, window):
    left, right = (time_of((window or {}).get(key)) for key in ("from", "to"))
    for row in atoms:
        observed = time_of(row.get("observed_at"))
        if observed is None or row.get("object_id") != object_id or row.get("cause_id", cause) != cause:
            continue
        if row.get("applicability") != "applicable" or row.get("result") != "observed" or row.get("provenance_verified") is not True:
            continue
        if (left is None or observed >= left) and (right is None or observed <= right):
            yield row


def candidate(rule, atoms, object_id, window=None):
    name, title, positives, negatives, confirmation = rule
    current = list(bounded_atoms(atoms, object_id, name, window))
    support = [row for row in current if any(matching(pair, row) for pair in positives)]
    refute = [row for row in current if any(matching(pair, row) for pair in negatives)]
    groups = {}
    for row in current:
        groups.setdefault(time_of(row["observed_at"]), []).append(row)
    verified = next(([row for row in group if any(matching(pair, row) for pair in confirmation)] for group in groups.values()
                     if confirmation and all(any(matching(pair, row) for row in group) for pair in confirmation)), [])
    contrary = {time_of(row["observed_at"]) for row in support + verified} & {time_of(row["observed_at"]) for row in refute}
    status = "conflict" if contrary else "confirmed" if verified else "refuted" if refute else "supported" if support else "unknown"
    positive = [row["id"] for row in support]
    negative = [row["id"] for row in refute]
    return {"id": name, "title": title, "status": status, "support_evidence_ids": positive, "refutation_evidence_ids": negative,
            "confirmation_evidence_ids": [row["id"] for row in verified], "conflicts": [row["id"] for row in refute if time_of(row["observed_at"]) in contrary],
            "support": {"status": "supported" if support else "unknown", "evidence_ids": positive},
            "refutation": {"status": "refuted" if refute else "unknown", "evidence_ids": negative},
            "missing_criteria": [{"predicate": pair[0], "value": pair[1]} for pair in positives + confirmation if not any(matching(pair, row) for row in current)]}
