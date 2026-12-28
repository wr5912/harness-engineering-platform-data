"""登记展示给研判助手的编号，提交时从同案冻结证据恢复原值。"""

import hashlib
import json
import re

from hep_lfx import business, current_run, progress


EVIDENCE_SOURCE = "threat-evidence"
SNAPSHOT_ID = "threat-evidence-snapshot"
REPAIR_ID = "threat-judgement-repair"
ALGORITHM = hashlib.sha256(b"threat-evidence/python-v1").hexdigest()
COMPATIBLE = {
    ALGORITHM,
    hashlib.sha256(b"threat-evidence/typescript-v1").hexdigest(),
    hashlib.sha256(b"threat-evidence/typescript-v2").hexdigest(),
    "5fd59554f3aa33c3bdb04223ae6ce0f63cc7952e2f8adef1b09579991dfa6168",
    "1b84c40f966994163dceb4bf8f7939ff7f133003ca5d63204da2073681fcaa32",
    "63d0ef8adfa2911ea7dad98bbfdd650b458653f325ed075e191d2a5f3015fd38",
    "403c3920fb3a14e1ad8ad87cf23e1862a6e690b3af28cb409b35a24beae124a6",
    "44ed0143ab6cd2259e966426c19a1823b76efa5ff787f342b9ee49ed13a9e26e",
    "f97da874677b89de104f98e0d7a0a35a73914f13549f7a38b2fd745e3f57f629",
    "22bcdf4acd4c5fc69f75fc39eae60e852a7adb95f4a6cb2d653bef1d1ef3e1bf",
    "080c16196801d44946380669d4ccc6ece5ea3ddee8dad55910536c5fe1973923",
    "d217ea4a482a331d13816b4f383bc325c6013fd44d799cd18f9c3554cd493499",
    "4a441f1d790397f17d503414d271086c5aa5ac4be1e88c15acce2a030d433fcc",
}
INCIDENT = re.compile(r"INC-[0-9]{8}-[0-9]{6}")
RANK = re.compile(r"(?:^|\.)(?:cmdline|command_line|commandLine|image|src_ip|dst_ip|dst_ports?|srcPort|dstPort|pass_count|denied_count|"
                  r"session_id|process_guid|parent_guid|observed_at|action|outcome|result|status)(?:\[[0-9]+\])?$", re.IGNORECASE)
NON_EVIDENCE = re.compile(r"(?:ref|entity_ref|node_id|activity_id|segment_id|parent_ref|event_type|rule_id|rule_name)", re.IGNORECASE)


def case_store(incident=None, **values):
    store = current_run.get()["business_state"]
    if incident is not None:
        if "threat_case" in store:
            raise ValueError("本次运行已装载案内状态")
        store["threat_case"] = {"incident": incident, "cached": {}, **values}
    if "threat_case" not in store:
        raise ValueError("缺少本次运行的案内状态")
    return store["threat_case"]


async def receipt(node, phase, incident=None):
    event = {"result": {"phase": phase}}
    if incident:
        event["incident_id"] = incident["incident_id"]
    await progress(node, status="completed", **event)
    return {"phase": phase}


def artifact(identity, filename, content, body, *, internal=False):
    return {"id": identity, "filename": filename, "contentType": content, "body": body, **({"internal": True} if internal else {})}


def clip(value, length):
    return value[:length] + "…" if len(value.encode("utf-16-le", errors="surrogatepass")) // 2 > length else value


def references(evidence):
    result = []
    for source in business("validation").SOURCES:
        candidates, visited = [], 0

        def collect(value, path, depth):
            nonlocal visited
            visited += 1
            if visited > 4096 or depth > 12 or len(path) > 240:
                return
            if type(value) in (bool, int, float) or isinstance(value, str) and value.strip():
                if path:
                    preview = clip(value, 120) if isinstance(value, str) else value
                    candidates.append((path, preview, RANK.search(path) is not None))
            elif isinstance(value, dict):
                for key, item in value.items():
                    if visited >= 4096:
                        break
                    if key and not re.search(r"[.\[\]]", key) and not NON_EVIDENCE.fullmatch(key):
                        collect(item, f"{path}.{key}" if path else key, depth + 1)
            elif isinstance(value, list) and path:
                for index, item in enumerate(value):
                    if visited >= 4096:
                        break
                    collect(item, f"{path}[{index}]", depth + 1)

        collect(evidence.get(source), "", 0)
        selected = sorted(sorted(range(len(candidates)), key=lambda index: not candidates[index][2])[:10])
        for index in selected:
            path, preview, _rank = candidates[index]
            result.append({"ref": f"R{len(result) + 1:03}", "source": source, "field": path, "preview": preview})
    return result


def sample(value, items, chars):
    if isinstance(value, str):
        return clip(value, chars)
    if isinstance(value, list):
        return [sample(item, items, chars) for item in value[:items]]
    if isinstance(value, dict):
        return {key: sample(item, items, chars) for key, item in value.items()}
    return value


def limit(result):
    def fits(value):
        return len(json.dumps(value, ensure_ascii=False, indent=2).encode()) <= 38_000

    if fits(result):
        return result
    evidence = result["evidence"]
    compact = {**result, "evidence_sampled": True}
    for items, chars in ((16, 384), (12, 384), (8, 256), (4, 192), (2, 128), (1, 96)):
        candidate = {**compact, "evidence": sample(evidence, items, chars)}
        if fits(candidate):
            return candidate
    refs = [{**row, "preview": clip(row["preview"], 48) if isinstance(row["preview"], str) else row["preview"]}
            for row in result["evidence_references"]]
    targets = [item for item in result["target_references"] if len(business("records").compact(item).encode()) <= 320]
    sources = business("validation").SOURCES
    scopes = evidence["enriched_context"]
    metadata = {key: value for key, value in evidence.items() if key != "enriched_context"}
    claim = evidence["event_snapshot"]["judgement_target"]["claim_type"]
    minimum = {"unified_event_id": evidence["unified_event_id"], "data_completeness": evidence["data_completeness"],
               "event_snapshot": {"judgement_target": {"claim_type": clip(claim, 192)}},
               "enriched_context": dict.fromkeys(sources)}
    for count in (50, 25, 10, 0):
        candidate = {**compact, "evidence": {**sample(metadata, 8, 160), "enriched_context":
                                             {source: sample(scopes.get(source), 1, 64) for source in sources}},
                     "evidence_references": refs[:count], "target_references": targets[:min(count, 20)]}
        if fits(candidate):
            return candidate
        candidate["evidence"] = minimum
        if fits(candidate):
            return candidate
    return {**compact, "soc_read_failures": [], "evidence": minimum, "evidence_references": [], "target_references": []}


def restore(snapshot, outcome, frozen):
    values = frozen["enriched_context"]
    decision = outcome["decision"]
    known = {item["ref"]: item for item in snapshot.get("references", [])}
    targets = {item["ref"]: item for item in snapshot.get("targets", [])}
    validation = business("validation")
    helper = business("records")

    def reference(ref, label):
        saved = known.get(ref)
        if saved is None or saved.get("source") not in validation.SOURCES:
            raise ValueError(f"{label} 引用的证据编号 {ref} 未在本次取证登记")
        source, path = saved["source"], saved["field"]
        return {"source": source, "field": path, "value": validation.resolve_evidence(values.get(source), path)}

    ids, facts = {}, []
    for offset, fact in enumerate(decision.get("facts", [])):
        ref = fact["ref"]
        if ref in ids:
            raise ValueError(f"事实重复引用 {ref}")
        cited = reference(ref, "verified_facts")
        if cited["value"] is None or cited["value"] == "":
            raise ValueError(f"verified_facts[{offset}] 的证据原值无法核对")
        identity = f"F{offset + 1:02}"
        ids[ref] = identity
        facts.append({"id": identity, "fact": fact["text"], "source": cited["source"]})

    def as_fact(ref, label):
        if ref in ids:
            return ids[ref]
        cited = reference(ref, label)
        value = cited["value"]
        if type(value) not in (str, bool, int, float):
            raise ValueError(f"{label}引用的 {ref} 无法核对冻结原值")
        if len(facts) >= 8:
            raise ValueError(f"{label}、事实与攻击链支持证据合计最多引用八个不同的证据编号")
        identity = f"F{len(facts) + 1:02}"
        display = helper.compact(value) if isinstance(value, bool) else value
        facts.append({"id": identity, "fact": f'{cited["field"]} = {display}', "source": cited["source"]})
        ids[ref] = identity
        return identity

    path = [{"description": item["description"], "fact_refs": [as_fact(ref, "已观察路径") for ref in item["refs"]]}
            for item in decision.get("path", [])]
    support = ([as_fact(ref, "攻击链支持证据") for ref in decision["chain_support_refs"]] if "chain_support_refs" in decision
               else [ref for item in path for ref in item["fact_refs"]])
    secondary = decision.get("secondary")
    secondary_refs = secondary.get("evidence_refs", []) if secondary else []
    if secondary and "evidence_refs" in secondary and (not isinstance(secondary_refs, list) or not 1 <= len(secondary_refs) <= 6
            or not all(isinstance(ref, str) and re.fullmatch(r"R[0-9]{3}", ref) for ref in secondary_refs)
            or len(set(secondary_refs)) != len(secondary_refs)):
        raise ValueError("secondary_findings 的 evidence_refs 必须是 1–6 个不同的冻结证据编号")
    cited_secondary = [reference(ref, "secondary_findings") for ref in secondary_refs]
    actions = []
    for item in decision.get("actions", []):
        saved = targets.get(item["target_ref"])
        if saved is None:
            raise ValueError(f'处置目标编号 {item["target_ref"]} 未在本次取证登记')
        actions.append({**{key: value for key, value in item.items() if key != "target_ref"},
                        "target": {key: value for key, value in saved.items() if key != "ref"}})
    claims = [{"claim": item["claim"], "result": "支持", "weight": item["weight"],
               "evidence": [reference(ref, "key_claims") for ref in item["refs"]]} for item in decision.get("claims", [])]
    counter = [{"claim": item["claim"], "fact": item["fact"], **reference(item["ref"], "counter_evidence")}
               for item in decision.get("counter", [])]
    output = {"unified_event_id": frozen["unified_event_id"], "verdict": decision["verdict"],
              "primary_claim": {"result": decision["primary_result"], "type": frozen["event_snapshot"]["judgement_target"]["claim_type"]},
              "confidence_score": decision["confidence_score"], "reasoning_summary": decision["summary"], "verified_facts": facts,
              "uncertainty_notes": decision.get("uncertainty"), "secondary_findings": {"type": secondary["type"], "description": secondary["description"]} if secondary else None,
              "attack_stage": decision.get("attack_stage"), "technique": decision.get("technique"), "technique_name": decision.get("technique_name"),
              "key_claims": claims, "counter_evidence": counter, "rule_optimization_suggestions": [], "recommended_actions": actions,
              "attack_chain_speculation": {"current_stage": decision.get("chain_stage", decision.get("attack_stage")), "observed_path": path,
                                           "possible_next_steps": decision.get("next_steps", []) if decision["verdict"] == "真实告警" else [],
                                           "supporting_evidence": helper.unique(support)}}
    return output, cited_secondary
