"""汇总同一次常规巡检的状态、基线和可达性结果。"""

from hep_lfx import business, current_run, resource


async def prepare(value, config, _context):
    return await business("scope").prepare(value, config, with_rules=True)


def status(_value):
    records = business("summary")
    assets = current_run.get()["shared"]["assets"]
    return records.summarize("status", [records.asset_item(asset, records.classify_status(asset)) for asset in assets])


def summarize(steps):
    checks = {
        name: steps.get(name, {"status": "failed", "error": "缺少子检查结果"})
        for name in ("status", "baseline", "reachability")
    }
    return business("summary").summarize_checks("routine", checks)


def artifacts(result, config, context):
    return business("report").artifacts(result, config, context, template=resource("inspection_template"))
