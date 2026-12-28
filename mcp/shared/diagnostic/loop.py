"""原生画布逐项执行、追加和复核已冻结的诊断检查。"""

import copy
import json
from dataclasses import dataclass

from hep_lfx import business, checkpoint, diagnostic_proposal, progress


@dataclass(frozen=True)
class Check:
    reason: str
    priority: int
    eligible: object
    execute: object


def snapshot(context, **fields):
    return {"diagnostic_id": context.shared.get("diagnostic_id", context.run_id), "round": context.loop["round"], **fields}


def key(context, name, check):
    return json.dumps([name, context.shared["scope"]["requested"], check.reason], sort_keys=True, ensure_ascii=False, separators=(",", ":"))


def available(context, checks):
    return sorted((name for name, check in checks.items() if check.eligible(context)
                   and key(context, name, check) not in context.loop["attempts"]), key=lambda name: -checks[name].priority)


async def stop(context, reason):
    context.loop["stop_reason"] = context.loop.get("stop_reason") or reason
    await context.save("diagnostic_loop")
    return snapshot(context, route="stop", reason=context.loop["stop_reason"])


async def select(context, checks, name, reason=None, selection="rule"):
    if name not in available(context, checks):
        return await stop(context, "前置未核或原检查已尝试；核对原执行，禁止自动重发")
    picked = checks[name]
    pending = {"check": name, "key": key(context, name, picked), "purpose": picked.reason, "reason": reason or picked.reason, "selection": selection}
    context.loop["pending"] = pending
    if context.shared["rounds"]:
        context.shared["rounds"][-1].update(next_check=name, reason=pending["reason"])
    await context.save("diagnostic_loop", "rounds")
    await progress(context.node, status="completed", result={"kind": "diagnostic-selection", "round": context.loop["round"] + 1, "pending": pending})
    return snapshot(context, validated=True, check=name)


async def execute(context, checks):
    loop = context.loop
    pending = loop.get("pending")
    if not pending or loop.get("stop_reason"):
        return await stop(context, "本轮没有通过校验的检查")
    if pending["check"] not in available(context, checks):
        return await stop(context, "冻结前置条件发生变化或原尝试未知，未派发")
    loop["round"] += 1
    attempt = {"status": "unknown", "node_id": context.node_id, "round": loop["round"]}
    loop["attempts"][pending["key"]] = attempt
    loop["staged"] = []
    # 先保存未知尝试。若查询或保存回执中断，下一次只能读取原尝试。
    await context.save("diagnostic_loop")
    await progress(context.node, status="completed", result={"kind": "diagnostic-attempt", "diagnostic_loop": copy.deepcopy(loop)})
    facts = await checks[pending["check"]].execute(context)
    loop["staged"] = facts
    loop["last"] = {"check": pending["check"], "fact_ids": [fact["id"] for fact in facts]}
    loop["pending"] = None
    await context.save("diagnostic_loop", "evidence_sequence", "scope", "assets")
    return snapshot(context, **loop["last"])


async def append(context):
    if context.loop.get("stop_reason"):
        return snapshot(context, facts=list(context.shared["facts"].values()))
    facts = {fact["id"]: fact for fact in context.loop["staged"]}
    context.shared["facts"].update(facts)
    await checkpoint({"facts": facts})
    return snapshot(context, appended_fact_ids=list(facts), facts=list(context.shared["facts"].values()))


def authentication_failure(fact):
    return any(item.get("http_status") in (401, 403) or item.get("error_code") in ("401", "403", "FORBIDDEN", "UNAUTHORIZED")
               for item in fact["request_attempts"])


async def candidates(context, assess):
    if context.loop.get("stop_reason"):
        return snapshot(context, candidates=context.shared["causes"], rounds=context.shared["rounds"])
    staged = context.loop["staged"]
    all_facts = list(context.shared["facts"].values())
    causes = assess(context, all_facts)
    context.shared["causes"] = causes
    blocked = [item["id"] for item in all_facts if authentication_failure(item)]
    if blocked:
        context.shared["authentication_blocker"] = {"kind": "soc-authentication", "evidence_ids": blocked, "retryable": False,
                                                 "reason": "SOC 已明确拒绝现有调用；保留来源，不替换授权"}
    for fact in staged:
        rounds = context.shared["rounds"]
        rounds.append({"id": f"round-{len(rounds) + 1}", "node_id": context.node_id, "recorded_at": business("evidence").now(),
                       "known_facts": list(context.shared["facts"]), "candidates": copy.deepcopy(causes), "evidence_ids": [fact["id"]],
                       "gaps": fact["gaps"], "next_check": None, "distinguishing_next_check": None, "reason": fact.get("message", fact["check"])})
    loop = context.loop
    if loop.get("last") and staged:
        attempt = next((item for item in loop["attempts"].values() if item["round"] == loop["round"]), None)
        if attempt is not None:
            attempt["status"] = "returned"
    loop["staged"] = []
    await context.save("causes", "rounds", "diagnostic_loop", "authentication_blocker")
    await progress(context.node, status="completed", result={"kind": "fault-check", "items": all_facts, "causes": causes,
                                                            "rounds": context.shared["rounds"], "diagnostic_loop": copy.deepcopy(loop)})
    return snapshot(context, candidates=causes, rounds=context.shared["rounds"])


async def decide(context, checks, blocker):
    evidence = business("evidence")
    if context.loop.get("stop_reason"):
        return await stop(context, context.loop["stop_reason"])
    if context.shared["request_count"] >= evidence.REQUEST_LIMIT or context.loop["round"] >= evidence.ROUND_LIMIT:
        return await stop(context, "本次请求或诊断轮数预算已到限")
    reason = blocker(context)
    if reason:
        return await stop(context, reason)
    statuses = {cause["status"] for cause in context.shared["causes"]}
    if "confirmed" in statuses and "conflict" not in statuses:
        return snapshot(context, route="sufficient")
    options = available(context, checks)
    if options and "conflict" not in statuses:
        chosen = options[0]
        return snapshot(context, route="rule", check=chosen, reason=checks[chosen].reason)
    return snapshot(context, route="proposal", reason="无尚未尝试且已满足前置的明确区分检查")


async def proposal(context, checks, proposer):
    options = available(context, checks)
    if not options or proposer is None:
        return await stop(context, "暂无已核的候选提议能力；保留已保存的事实及证据缺口")
    attempt = {"round": context.loop["round"], "status": "unknown", "choices": options}
    context.loop["proposals"].append(attempt)
    await context.save("diagnostic_loop")
    try:
        decision = await proposer(context, options)
    except RuntimeError as error:
        attempt.update(status="timeout", error=str(business("evidence").redact(str(error)))[:300])
        return await stop(context, "未取得有效的受控提议；已保存事实，不重试")
    attempt.update(status="returned", proposal=decision)
    await context.save("diagnostic_loop")
    if decision.get("check"):
        return await select(context, checks, decision["check"], decision.get("reason"), "controlled-proposal")
    return await stop(context, decision.get("reason") or "无合规的区分检查")


async def controlled_proposal(context, options, available_checks):
    choices = []
    for name in options:
        entry = available_checks.get(name)
        if entry:
            alias, operation, args = entry
            choices.append({"check": name, "connection": context.config["connections"][alias], "operation": operation, "args": args})
    if not choices:
        return {"check": None, "reason": "已核剩余检查没有可供受控提议的 GET 合同。"}
    fields = ("id", "check", "status", "observed_at", "gaps", "atoms", "message", "execution_status")
    facts = [{key: fact[key] for key in fields if key in fact} for fact in context.shared["facts"].values()]
    return await diagnostic_proposal(choices, facts, context.shared["causes"], timeout_ms=context.loop.get("proposal_budget_ms", 30_000))


async def step(context, name, value, checks, assess, blocker, report, proposer=None):
    if name == "accept":
        return snapshot(context, scope=context.shared["scope"])
    if name == "context":
        evidence = business("evidence")
        return snapshot(context, request_limit=evidence.REQUEST_LIMIT, round_limit=context.loop["round_limit"])
    if name == "first":
        options = available(context, checks)
        reason = context.loop.get("stop_reason") or blocker(context)
        return await stop(context, reason or "已核原诊断，无新检查；原事实保留") if reason or not options else await select(context, checks, options[0])
    if name == "execute":
        return await execute(context, checks)
    if name == "append":
        return await append(context)
    if name == "candidates":
        return await candidates(context, assess)
    if name == "decision":
        return await decide(context, checks, blocker)
    if name == "rule":
        return await select(context, checks, value.get("check"), value.get("reason"))
    if name == "proposal":
        return await proposal(context, checks, proposer)
    if name in ("report", "stop"):
        result = report(context, "evidence-loop-stopped" if name == "stop" else "evidence-loop-report")
        return {**result, "diagnostic_loop": copy.deepcopy(context.loop), "stop_reason": context.loop.get("stop_reason")}
    raise ValueError("诊断画布步骤未登记")
