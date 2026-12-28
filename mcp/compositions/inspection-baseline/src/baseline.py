"""根据最新报告与当前模板就绪信息核对基线结论。"""

from hep_lfx import business, current_run


def valid_readiness(asset_id, report, ready):
    if not isinstance(report, dict) or not isinstance(ready, dict) or str(ready.get("assetId")) != str(asset_id):
        return False
    items, count, applicable = ready.get("items"), ready.get("memberCount"), ready.get("applicableCount")
    return (isinstance(items, list) and type(ready.get("templateScopeMatched")) is bool
            and type(count) is int and type(applicable) is int and 0 <= applicable <= count == len(items))


def valid_applicability(ready):
    ids = set()
    applicable = 0
    for item in ready["items"]:
        item_id = item.get("itemId") if isinstance(item, dict) else None
        if item_id is None or str(item_id) in ids or type(item.get("applicable")) is not bool:
            return False
        ids.add(str(item_id))
        if item["applicable"] != (item.get("applicabilityReason") == "MATCHED"):
            return False
        applicable += int(item["applicable"])
    return applicable == ready["applicableCount"]


def template_gap(report, ready, run, flag, reasons):
    no_template = "NO_TEMPLATE" in reasons or ("templateId" in ready and ready["templateId"] is None)
    if no_template:
        conflict = (flag or ready.get("templateId") or report.get("templateId") or run.get("templateId")
                    or ready["memberCount"] or ready["applicableCount"] or ready["templateScopeMatched"]
                    or any(reason != "NO_TEMPLATE" for reason in reasons))
        return (("BASELINE_EVIDENCE_CONFLICT", "未绑定模板原因与模板或采集证据冲突") if conflict
                else ("NO_TEMPLATE", "设备未绑定基线模板"))
    if not ready.get("templateId"):
        return "TEMPLATE_BINDING_UNVERIFIED", "当前模板绑定信息缺失，不能推断未绑定或失效"
    if (not ready["templateScopeMatched"] or not ready["memberCount"]
            or any(isinstance(item, dict) and item.get("conditionError") is not None for item in ready["items"])):
        return "BASELINE_CONFIGURATION_UNRESOLVED", "模板范围不匹配、没有成员项或存在配置错误"
    return None


def coverage_status(ready, run, flag, reason, reasons):
    count, coverage = ready["applicableCount"], ready.get("coverageReason")
    if "NO_DATA" in reasons:
        conflict = flag or not count or any(value not in ("NO_DATA", "APPLICABLE_ITEMS_PRESENT") for value in reasons)
        return (("unknown", "BASELINE_EVIDENCE_CONFLICT", "未采集原因与检查结论或适用证据冲突") if conflict
                else ("unknown", "NO_DATA", "SOC未采集到基线数据"))
    if not run:
        return "unknown", "BASELINE_REPORT_MISSING", "SOC 未返回基线报告；未提供明确未采集原因"
    if not count:
        no_items = (ready.get("assetType") and coverage == "NO_APPLICABLE_ITEM" and not flag
                    and reason in ("NO_APPLICABLE_ITEM", "NO_APPLICABLE_ITEMS")
                    and all(item.get("applicabilityReason") == "ASSET_SCOPE_NOT_MATCHED" for item in ready["items"]))
        return (("not_applicable", "NO_APPLICABLE_ITEM", "报告与当前逐项证据均明确无适用项") if no_items
                else ("unknown", "APPLICABILITY_UNRESOLVED", "没有有效适用项；停用、不支持及缺少配置不能当作不适用"))
    if coverage != "APPLICABLE_ITEMS_PRESENT":
        return "unknown", "BASELINE_EVIDENCE_CONFLICT", "当前适用数量与覆盖原因冲突"
    if flag == "1":
        return "normal", "BASELINE_PASSED", "读取到的基线报告标记为达标；未核实模板内容版本及报告时效"
    if flag == "0":
        return "abnormal", "BASELINE_NOT_PASSED", "读取到的基线报告标记为不达标；未核实模板内容版本及报告时效"
    return "unknown", "BASELINE_CONCLUSION_UNKNOWN", "SOC 未给出可判定的基线结论"


def evidence_status(asset_id, report, ready):
    if not valid_readiness(asset_id, report, ready):
        return "unknown", "INVALID_BASELINE_EVIDENCE", "基线报告或就绪信息结构、对象与数量不一致"
    run = report.get("run")
    if run is not None and not isinstance(run, dict):
        return "unknown", "INVALID_BASELINE_REPORT", "基线报告结构无效"
    fields = run or {}
    identities = (report.get("assetId"), fields.get("assetId"))
    if any(identity is not None and str(identity) != str(asset_id) for identity in identities):
        return "unknown", "BASELINE_ASSET_MISMATCH", "基线报告返回了不同资产"
    flag = str(fields["passFlag"]) if fields.get("passFlag") is not None else ""
    reason = fields.get("notCheckedReason")
    reasons = [value for value in (reason, ready.get("coverageReason")) if value is not None]
    if flag in ("0", "1") and (reason or any(value in ("NO_TEMPLATE", "NO_DATA") for value in reasons)):
        return "unknown", "BASELINE_EVIDENCE_CONFLICT", "基线通过标志与未检查原因冲突"
    gap = template_gap(report, ready, fields, flag, reasons)
    if gap:
        return "unknown", *gap
    if not valid_applicability(ready):
        return "unknown", "INVALID_APPLICABILITY_EVIDENCE", "逐项适用依据缺失、重复或矛盾"
    template = fields.get("templateId")
    if run is not None and (fields.get("assetId") is None
                            or str(template if template is not None else report.get("templateId")) != str(ready["templateId"])):
        return "unknown", "BASELINE_TEMPLATE_MISMATCH", "报告主体或当前模板身份无法核实"
    return coverage_status(ready, run is not None, flag, reason, reasons)


def classify(asset_id, report, ready):
    status, reason, message = evidence_status(asset_id, report, ready)
    facts = {"report": report, "readiness": ready, "consistency": "两次读取不构成事务快照，未核实模板内容版本"}
    item = {"status": status, "reasonCode": reason, "message": message, "facts": facts}
    if status == "unknown":
        item["recommendation"] = "在 SOC 核对模板分配、有效核查项与采集状态，取得当前报告后重新巡检。"
    if status == "abnormal":
        item["recommendation"] = "按报告中的不合规项整改并重新核查。"
    return item


async def prepare(value, config, _context):
    return await business("scope").prepare(value, config)


def scope(value):
    return business("scope").scoped_items(value)


async def read_check(value, operation, **options):
    connection = current_run.get()["config"]["connections"]["ingest"]
    try:
        response = await business("scope").read(connection, operation, {"assetId": value["item"]["assetId"], **options})
        return {"data": response["data"]} if "data" in response else {}
    except Exception as error:
        return {"error": str(error)}


async def report(value):
    return await read_check(value, "get_admin_baseline_report_latest", includeChildren=False)


async def readiness(value):
    return await read_check(value, "get_admin_baseline_readiness")


def assess(value):
    report_receipt, ready_receipt = value["report"], value["readiness"]
    report_value, ready_value = report_receipt.get("data"), ready_receipt.get("data")
    if report_receipt.get("error") or ready_receipt.get("error"):
        item = {"status": "failed", "reasonCode": "BASELINE_READ_FAILED", "message": "基线接口未完整返回，保留已取得的证据",
                "facts": {"report": report_receipt if report_receipt.get("error") else report_value,
                          "readiness": ready_receipt if ready_receipt.get("error") else ready_value}}
    else:
        item = classify(value["item"]["assetId"], report_value, ready_value)
    return business("summary").asset_item(value["item"], item)


def summarize(value):
    return business("summary").summarize("baseline", value["items"], execution_status="unverified")
