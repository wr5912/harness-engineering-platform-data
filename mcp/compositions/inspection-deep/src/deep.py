"""保留常规巡检和漏洞检查的原始证据，汇总综合完成性。"""

from hep_lfx import business, resource


async def prepare(value, config, _context):
    return await business("scope").prepare(value, config, with_rules=True)


def summarize(steps):
    routine = steps.get("routine")
    routine_checks = routine.get("checks") if routine is not None else None
    if routine_checks is None:
        routine_checks = {"routine": routine if routine is not None else {"status": "failed", "error": "缺少常规巡检结果"}}
    vulnerabilities = steps.get("vulnerabilities")
    if vulnerabilities is None:
        vulnerabilities = {"status": "failed", "error": "缺少漏洞检查结果"}
    summary = business("summary")
    result = summary.summarize_checks("deep", {**routine_checks, "vulnerabilities": vulnerabilities})
    if routine is not None and not summary.check_complete(routine):
        result.update(complete=False, status="incomplete")
    return result


def artifacts(result, config, context):
    return business("report").artifacts(result, config, context, template=resource("inspection_template"))
