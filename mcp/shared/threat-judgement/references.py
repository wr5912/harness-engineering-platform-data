"""登记展示给研判助手的编号，提交时从同案冻结证据恢复原值。"""

import hashlib
import json
import re
from collections import Counter

from hep_lfx import business, current_run, progress


EVIDENCE_SOURCE = "threat-evidence"
SNAPSHOT_ID = "threat-evidence-snapshot"
REPAIR_ID = "threat-judgement-repair"
ALGORITHM = hashlib.sha256(b"threat-evidence/python-v1").hexdigest()
INCIDENT = re.compile(r"INC-[0-9]{8}-[0-9]{6}")
RANK = re.compile(r"(?:^|\.)(?:cmdline|command_line|commandLine|image|src_ip|dst_ip|dst_ports?|srcPort|dstPort|pass_count|denied_count|"
                  r"session_id|process_guid|parent_guid|observed_at|action|outcome|result|status)(?:\[[0-9]+\])?$", re.IGNORECASE)
NON_EVIDENCE = re.compile(r"(?:ref|entity_ref|node_id|activity_id|segment_id|parent_ref|event_type|rule_id|rule_name)", re.IGNORECASE)
ACTIVITY_FIELD = re.compile(r"(?:(.*)\.)?(process_activities|file_operations|authentication_activities|network_details|other_activities)\[\d+\]\.([^.\[\]]+)")
EDR_RANK = {
    **dict.fromkeys(("result", "outcome", "status", "operation", "action"), 5),
    **dict.fromkeys(("command_line", "path"), 4),
    **dict.fromkeys(("process_image", "destination_ip", "destination_port"), 3),
    **dict.fromkeys(("source_ip", "authentication_session_id", "network_session_id"), 2),
    **dict.fromkeys(("process_guid", "parent_process_guid", "observed_at", "account"), 1),
}
REFERENCE_LIMIT = 10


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
    return value[:length] + "…" if len(value) > length else value


def select_activities(candidates, ranked):
    records = {}
    for index in ranked:
        path = candidates[index][0]
        match = ACTIVITY_FIELD.fullmatch(path)
        if match:
            scope, kind, field = match.groups()
            records.setdefault((scope, kind, path.rsplit(".", 1)[0]), {})[field] = index

    def value(fields, name):
        index = fields.get(name)
        return candidates[index][1] if index is not None else None

    rows = []
    for (scope, kind, _path), fields in records.items():
        action = next(iter(fields.values()))
        if candidates[action][2] >= 3:
            subject = (scope, value(fields, "account"))
            signature = (kind, subject, candidates[action][1], value(fields, "destination_ip"))
            rows.append({"kind": kind, "scope": scope, "subject": subject, "signature": signature,
                         "action": action, "fields": fields, "time": value(fields, "observed_at")})
    chronological = sorted((row for row in rows if row["time"]),
                           key=lambda row: (row["time"], str(row["signature"]), str(value(row["fields"], "source_record_id"))))
    counts = Counter(row["signature"] for row in rows)
    rows.sort(key=lambda row: (-candidates[row["action"]][2], counts[row["signature"]], row["time"] or ""))
    selected = set()

    def add(*indexes):
        for index in indexes:
            if len(selected) < REFERENCE_LIMIT:
                selected.add(index)

    def cover(key):
        seen = {row[key] for row in rows if row["action"] in selected}
        for row in rows:
            if row[key] not in seen:
                add(row["action"])
                seen.add(row[key])

    cover("kind")
    cover_timeline(chronological, value, selected, add)
    cover("subject")
    cover("signature")
    add(*ranked)
    return sorted(selected)


def cover_timeline(chronological, value, selected, add):
    parents = {}
    for row in chronological:
        fields = row["fields"]
        if "process_guid" in fields:
            parents.setdefault((row["scope"], value(fields, "process_guid")), row)
    for child in chronological:
        fields = child["fields"]
        parent = parents.get((child["scope"], value(fields, "parent_process_guid")))
        if parent and parent is not child and parent["time"] <= child["time"]:
            pair = (parent["action"], child["action"], parent["fields"]["process_guid"], fields["parent_process_guid"])
            if len(selected.union(pair)) <= REFERENCE_LIMIT:
                add(*pair)
                break
    if chronological:
        first, last = chronological[0], chronological[-1]
        add(first["action"], last["action"])
        starts, ends = {}, {}
        for row in chronological:
            starts.setdefault(row["signature"], row)
            ends[row["signature"]] = row
        for row in (first, last, *chronological):
            start, end = starts[row["signature"]], ends[row["signature"]]
            if row["action"] in selected and start["time"] != end["time"]:
                add(start["action"], end["action"])
                break


def reference_candidates(source_value, terminal):
    budget = 8192 if terminal else 4096
    candidates, visited = [], 0

    def collect(value, path, depth, record=None):
        nonlocal visited
        visited += 1
        if visited > budget or depth > 12 or len(path) > 240:
            return
        if path and (type(value) in (bool, int, float) or isinstance(value, str) and value.strip()):
            name = path.rsplit(".", 1)[-1]
            rank = EDR_RANK.get(name, 0) if terminal else int(RANK.search(path) is not None)
            if terminal and name == "operation" and record.get("contributing_alert_id") and record.get("event_type") == value:
                rank = 0
            candidates.append((path, value, rank))
        elif isinstance(value, dict):
            for key, item in value.items():
                if visited >= budget:
                    break
                if key and not re.search(r"[.\[\]]", key) and not NON_EVIDENCE.fullmatch(key):
                    collect(item, f"{path}.{key}" if path else key, depth + 1, value)
        elif isinstance(value, list) and path:
            seen = set()
            for index, item in enumerate(value):
                if visited >= budget:
                    break
                if terminal and isinstance(item, dict) and item.get("source_record_id") is not None:
                    key = json.dumps(item, sort_keys=True, ensure_ascii=False)
                    if key in seen:
                        continue
                    seen.add(key)
                collect(item, f"{path}[{index}]", depth + 1)

    collect(source_value, "", 0)
    return candidates


def references(evidence):
    result = []
    for source in business("validation").SOURCES:
        terminal = source == "edr_detail"
        candidates = reference_candidates(evidence.get(source), terminal)
        ranked = sorted(range(len(candidates)), key=lambda index: -candidates[index][2])
        selected = (select_activities(candidates, ranked) if terminal and len(ranked) > REFERENCE_LIMIT
                    else sorted(ranked[:REFERENCE_LIMIT]))
        for index in selected:
            path, value, _rank = candidates[index]
            preview = clip(value, 120) if isinstance(value, str) else value
            result.append({"ref": f"R{len(result) + 1:03}", "source": source, "field": path, "preview": preview})
    return result


def referenced_rows(refs):
    pins = {}
    for ref in refs:
        path = f"enriched_context.{ref['source']}.{ref['field']}"
        for match in re.finditer(r"\[(\d+)\]", path):
            pins.setdefault(path[:match.start()], set()).add(int(match[1]))
    return pins


def sample(value, items, chars, pins, path=""):
    if isinstance(value, str):
        return clip(value, chars)
    if isinstance(value, list):
        keep = pins.get(path, set())
        end = max(items, max(keep, default=-1) + 1)
        # 引用沿用冻结数据的原始位置。
        return [sample(item, items, chars, pins, f"{path}[{index}]") if index < items or index in keep else None
                for index, item in enumerate(value[:end])]
    if isinstance(value, dict):
        return {key: sample(item, items, chars, pins, f"{path}.{key}" if path else key) for key, item in value.items()}
    return value


def limit(result):
    def fits(value):
        return len(json.dumps(value, ensure_ascii=False, indent=2).encode()) <= 38_000

    if fits(result):
        return result
    evidence = result["evidence"]
    compact = {**result, "evidence_sampled": True}
    refs = result["evidence_references"]
    pins = referenced_rows(refs)
    for items, chars in ((16, 384), (12, 384), (8, 256), (4, 192), (2, 128), (1, 96)):
        candidate = {**compact, "evidence": sample(evidence, items, chars, pins)}
        if fits(candidate):
            return candidate
    refs = [{**row, "preview": clip(row["preview"], 48) if isinstance(row["preview"], str) else row["preview"]} for row in refs]
    targets = [item for item in result["target_references"] if len(business("records").compact(item).encode()) <= 320]
    sources = business("validation").SOURCES
    scopes = evidence["enriched_context"]
    metadata = {key: value for key, value in evidence.items() if key != "enriched_context"}
    claim = evidence["event_snapshot"]["judgement_target"]["claim_type"]
    minimum = {"unified_event_id": evidence["unified_event_id"], "data_completeness": evidence["data_completeness"],
               "event_snapshot": {"judgement_target": {"claim_type": clip(claim, 192)}},
               "enriched_context": dict.fromkeys(sources)}
    for count in (10, 5, 2, 1, 0):
        kept_ids = {ref["ref"] for source in sources for ref in [row for row in refs if row["source"] == source][:count]}
        kept = [ref for ref in refs if ref["ref"] in kept_ids]
        pins = referenced_rows(kept)
        sampled = {source: sample(scopes.get(source), 1, 64, pins, f"enriched_context.{source}") for source in sources}
        candidate = {**compact, "evidence": {**sample(metadata, 8, 160, {}), "enriched_context": sampled},
                     "evidence_references": kept, "target_references": targets[:min(count * len(sources), 20)]}
        if fits(candidate):
            return candidate
    candidate = {**compact, "evidence": minimum, "evidence_references": [], "target_references": []}
    return candidate if fits(candidate) else {**candidate, "soc_read_failures": []}


def restore_findings(decision, reference):
    validation = business("validation")
    rows = decision.get("findings", [])
    validation.require(isinstance(rows, list) and len(rows) <= 8, "findings 必须为最多八项的行为发现数组")
    facts = {fact["ref"] for fact in decision.get("facts", [])}
    claims = [set(claim["refs"]) for claim in decision.get("claims", [])]
    findings, seen = [], set()
    for index, row in enumerate(rows):
        label = f"findings[{index}]"
        validation.require(validation.exact(row, ("type", "nature", "description", "evidence_refs")),
                           f"{label} 只接受类型、性质、说明和本案证据编号")
        refs = row["evidence_refs"]
        validation.require(isinstance(refs, list) and 1 <= len(refs) <= 8
                           and all(isinstance(ref, str) and re.fullmatch(r"R[0-9]{3}", ref) for ref in refs)
                           and len(set(refs)) == len(refs),
                           f"{label} 必须引用 1–8 个不同的冻结证据编号")
        evidence = [reference(ref, label) for ref in refs]
        validation.require(all(validation.nonempty(item["value"]) and validation.observation_field(item["field"]) for item in evidence),
                           f"{label} 须引用非空观察证据")
        validation.require(any(set(refs) <= claim for claim in claims),
                           f"{label} 的全部证据编号须由同一条 claims[].refs 覆盖")
        validation.require(any(ref in facts and item["source"] in ("graph", "edr_detail", "threat_intel")
                               for ref, item in zip(refs, evidence)),
                           f"{label} 至少一项关联图、终端明细或威胁情报编号须直接引用于 facts")
        key = (validation.finding_text_key(row["type"]), tuple(sorted(refs)))
        validation.require(key not in seen, f"{label} 重复引用了同一组编号描述同类行为")
        seen.add(key)
        findings.append({**{key: row[key] for key in ("type", "nature", "description")}, "evidence": evidence})
    return findings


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
              "uncertainty_notes": decision.get("uncertainty"), "findings": restore_findings(decision, reference),
              "attack_stage": decision.get("attack_stage"), "technique": decision.get("technique"), "technique_name": decision.get("technique_name"),
              "key_claims": claims, "counter_evidence": counter, "rule_optimization_suggestions": [], "recommended_actions": actions,
              "attack_chain_speculation": {"current_stage": decision.get("chain_stage", decision.get("attack_stage")), "observed_path": path,
                                           "possible_next_steps": decision.get("next_steps", []) if decision["verdict"] == "真实告警" else [],
                                           "supporting_evidence": helper.unique(support)}}
    return output
