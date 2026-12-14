"""读取已有漏洞记录，保留宿主和直接子资产的覆盖情况。"""

import json
import unicodedata

from hep_lfx import business, current_run


MAX_SAFE_INTEGER = 2**53 - 1
IDENTITY_FIELDS = ("id", "vulnerabilityId", "cveId")
# 保留冻结版对常见编号、标点和 JSON 回退标识的展示顺序。
PUNCTUATION_ORDER = str.maketrans({char: chr(index + 1) for index, char in
                                  enumerate(" _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$")})


async def prepare(value, config, _context):
    return await business("scope").prepare(value, config)


def scope(value):
    return business("scope").scoped_items(value)


def master_connection():
    return current_run.get()["config"]["connections"]["master"]


def add_children(targets, children, asset_id):
    for child in children:
        child_id = child.get("assetId") if isinstance(child, dict) else None
        if (type(child_id) is not int or not 0 < child_id <= MAX_SAFE_INTEGER or child_id == asset_id
                or type(child.get("hostAssetId")) is not int or child["hostAssetId"] != asset_id):
            raise ValueError("子资产标识或宿主归属不一致")
        targets[child_id] = child


async def children(value):
    asset = value["item"]
    asset_id = asset["assetId"]
    shared_scope = business("scope")
    targets, errors = {asset_id: asset}, []
    expected, page = None, 1
    try:
        while True:
            reply = await shared_scope.read(master_connection(), "get_soc_asset_registration_children",
                                            {"assetId": asset_id, "page": page})
            records = shared_scope.rows(reply)
            data = reply.get("data")
            total = data.get("total") if isinstance(data, dict) else None
            if (type(total) is not int or not 0 <= total <= MAX_SAFE_INTEGER
                    or (expected is not None and expected != total)):
                raise ValueError("子资产分页总数无效或变化")
            expected = total
            before = len(targets)
            add_children(targets, records, asset_id)
            if len(targets) - 1 > expected:
                raise ValueError("子资产返回超过声明总数")
            if len(targets) - 1 == expected:
                break
            if len(targets) == before:
                raise ValueError("子资产分页不完整")
            page += 1
    except Exception as error:
        errors.append(str(error))
    return {**value, "asset": asset, "items": list(targets.values()), "errors": errors}


async def observations(value):
    shared_scope = business("scope")
    source = shared_scope.pick(value["item"], ("assetId", "hostAssetId"))
    try:
        reply = await shared_scope.read(master_connection(), "get_soc_asset_vulnerabilities",
                                        {"assetId": source["assetId"]})
        records = shared_scope.rows(reply)
        if any(not isinstance(record, dict) for record in records):
            raise ValueError("漏洞明细不是对象")
        return {**source, "observed_at": shared_scope.now(), "records": records}
    except Exception as error:
        return {**source, "error": str(error)}


def compact_json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def identity_text(value):
    if isinstance(value, dict):
        return "[object Object]"
    if isinstance(value, list):
        return ",".join(identity_text(item) if item is not None else "" for item in value)
    if isinstance(value, bool):
        return compact_json(value)
    return str(value)


def text_order(value):
    normalized = unicodedata.normalize("NFD", value)
    primary = "".join(char for char in normalized.casefold() if not unicodedata.combining(char))
    return primary.translate(PUNCTUATION_ORDER), normalized.casefold(), normalized.swapcase()


def key_order(key):
    if key.isascii() and key.isdecimal() and len(key) <= 10:
        index = int(key)
        if index < 2**32 - 1 and key == str(index):
            return 0, index
    return 1, text_order(key)


def record_identity(record):
    for key in IDENTITY_FIELDS:
        if record.get(key) is not None:
            return identity_text(record[key])
    return compact_json({key: record[key] for key in sorted(record, key=key_order)})


def ordered_findings(observations):
    findings = []
    for identity in sorted(observations, key=text_order):
        entries = observations[identity]
        ordered = sorted(entries, key=lambda item: (item["sourceAssetId"], text_order(compact_json(item["record"]))))
        findings.append({"identity": identity, "observations": ordered,
                         "sourceAssetIds": sorted({entry["sourceAssetId"] for entry in entries})})
    return findings


def assess(value):
    asset = value["asset"]
    asset_id = asset["assetId"]
    errors, sources, collected = list(value["errors"]), [], {}
    for source in value["items"]:
        source_id = source["assetId"]
        if source_id != asset_id and source.get("hostAssetId") != asset_id:
            errors.append(f"来源归属不一致：资产 {asset_id} 未绑定来源 {source_id}；不纳入该来源观测")
            continue
        if source.get("error"):
            host_path = "" if source_id == asset_id else f'（宿主 {source["hostAssetId"]}）'
            errors.append(f'资产 {source_id}：{host_path}{source["error"]}')
            continue
        sources.append({**source, "records": len(source["records"])})
        for record in source["records"]:
            identity = record_identity(record)
            collected.setdefault(identity, []).append({"sourceAssetId": source_id, "record": record})
    findings = ordered_findings(collected)
    if errors:
        outcome = {"status": "failed", "message": "漏洞数据未完整读取", "coverage": "incomplete",
                   "recommendation": "核对读取失败原因；尚未执行补采或扫描。"}
    elif findings:
        outcome = {"status": "abnormal", "message": f"查询到 {len(findings)} 条去重漏洞记录",
                   "coverage": "existing_records_only", "recommendation": "核对已有漏洞的处置状态；尚未执行整改。"}
    else:
        outcome = {"status": "normal", "message": "没有漏洞", "coverage": "existing_records_only"}
    return business("summary").asset_item(asset, {**outcome, "findings": findings, "errors": errors,
                                                 "sources": sorted(sources, key=lambda source: source["assetId"])})


def summarize(value):
    return business("summary").summarize("vulnerabilities", value["items"], execution_status="unverified")
