"""核对研判结论与同案冻结的事实、主张和观察目标。"""

import copy
import hashlib
import json
import re
import unicodedata

from hep_lfx import business


SOURCES = ("graph", "edr_detail", "asset", "threat_intel", "history")
VERDICTS = ("误报", "真实告警", "可疑")
FIELDS = ("unified_event_id verdict primary_claim findings confidence_score attack_stage technique technique_name "
          "verified_facts key_claims counter_evidence uncertainty_notes attack_chain_speculation rule_optimization_suggestions "
          "recommended_actions reasoning_summary").split()
FORBIDDEN = re.compile(r"172\.16\.138\.232|:18060|渗透攻击平台|penetration platform", re.IGNORECASE)
DECLARATION = re.compile(r"研判目标|原始主张|事件主张|威胁事件声明|锚定规则|推理规则|规则命中|规则名称|规则描述|事件类型为")
INTERNAL = re.compile(r"(?<![A-Za-z0-9_])E[0-9]+(?![A-Za-z0-9_]|-SEG-[0-9]{3}(?![A-Za-z0-9_-]))")
GUID = re.compile(r"(?<![\w-])[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}(?![\w-])", re.IGNORECASE | re.ASCII)
LITERAL = re.compile(r"[`\"'“”‘’/\\]|命令|脚本|文件|路径|参数|进程|注册表|哈希|标识|编号|\b(?:cmdline|command|path|file|hash|id|url|uri)\b", re.IGNORECASE)
EXPLICIT = re.compile(rf"(?:内部实体|实体)\s*[:：]?\s*({INTERNAL.pattern}(?:(?:\s*[、,，]\s*|\s*(?:和|与|及)\s*){INTERNAL.pattern})*)")
NATIVE_JOIN = re.compile(r"[A-Za-z0-9_./\\:@-]")
DECLARATION_KEYS = re.compile(r"(?:ruleid|rule_id|rule_ids|rulename|rule_name|ruletype|rule_type|event_type|eventtype|claim_type|verdict|"
                              r"confidence_score|data_completeness|classification|attack_stage|technique|technique_name)", re.IGNORECASE)
PLACEHOLDERS = {"暂无建议", "无建议", "没有建议", "没有优化建议", "暂无优化建议", "取证失败", "无法优化", "无法生成建议",
                "待确认", "提高准确率", "结合上下文", "增加白名单", "优化规则"}


def require(condition, message):
    if not condition:
        raise ValueError(message)


def exact(value, keys):
    return isinstance(value, dict) and value.keys() == set(keys)


def without_guids(value):
    return GUID.sub(lambda match: " " * len(match[0]), value)


def readable(value):
    return isinstance(value, str) and bool(value.strip()) and INTERNAL.search(without_guids(value)) is None


def unit(value):
    return type(value) in (int, float) and 0 <= value <= 1


def resolve_evidence(value, path):
    if not isinstance(path, str) or not re.fullmatch(r"[^.\[\]]+(?:\.[^.\[\]]+|\[[0-9]+\])*", path):
        return None
    for key, offset in re.findall(r"([^.\[\]]+)|\[([0-9]+)\]", path):
        part = offset or key
        if isinstance(value, list) and re.fullmatch(r"[0-9]{1,9}", part) and int(part) < len(value):
            value = value[int(part)]
        elif isinstance(value, dict) and not offset and part in value:
            value = value[part]
        else:
            return None
    return value


def verify_frozen(snapshot):
    field = business("records").field
    raw = field(snapshot, "files", "five-source-output.json")
    require(isinstance(raw, str) and hashlib.sha256(raw.encode()).hexdigest() == field(snapshot, "run", "input_sha256"),
            "原取证快照的五源证据摘要无法核对，已保留 SOC 认领状态")
    evidence = json.loads(raw)
    require(isinstance(evidence, dict) and evidence.get("unified_event_id") == snapshot["run"]["incident_id"]
            and isinstance(field(evidence, "event_snapshot", "judgement_target"), dict)
            and isinstance(evidence.get("enriched_context"), dict), "原取证快照的事件或冻结目标不符")
    return evidence


def event_entity_identities(entity, rows):
    ips = [entity.get("ip"), entity.get("value") if entity.get("entity_type") == "ip" else None]
    hosts = [entity.get("host_name") or entity.get("hostname"), entity.get("value") if entity.get("entity_type") == "hostname" else None]
    for alias in rows(entity.get("aliases")):
        if alias.get("type") == "ip":
            ips.append(alias.get("value"))
        if alias.get("type") == "hostname":
            hosts.append(alias.get("value"))
    for ip in list(filter(readable, ips)) or [None]:
        for host in list(filter(readable, hosts)) or [None]:
            yield {"ip": ip, "host_name": host, "asset_id": entity.get("asset_id")}


def endpoint_identity(value):
    identity = {key: value[key] for key in ("asset_id", "host_name", "ip") if isinstance(value.get(key), str) and value[key].strip()}
    # 保持已登记目标字段的固定顺序，用于生成稳定编号。
    asset_id = value.get("asset_id")
    if type(asset_id) is int and 0 < asset_id < 2**53:
        identity = {"asset_id": str(asset_id), **identity}
    return identity if identity.get("ip") or identity.get("asset_id") else None


def network_observations(graph, edr, rows):
    for key in ("firewall_sessions", "ids_probe_alerts", "login_sequence"):
        yield from rows(graph.get(key))
    for entity in [*rows(edr.get("assets")), *rows(edr.get("entities"))]:
        for segment in rows(entity.get("activity_segments")):
            yield from rows(segment.get("network_details"))


def observed_endpoints(evidence):
    helper = business("records")
    context = evidence["enriched_context"]
    asset, graph, edr = (helper.object_value(context.get(key)) for key in ("asset", "graph", "edr_detail"))
    identities, ports = [], {}

    def add(value):
        identity = endpoint_identity(value)
        if identity is not None:
            identities.append(identity)

    def port(ip, number):
        if isinstance(ip, str) and ip and re.fullmatch(r"[1-9][0-9]{0,4}", str(number)) and int(number) <= 65535:
            ports.setdefault(ip, set()).add(int(number))

    for entity in helper.rows(evidence["event_snapshot"].get("entities")):
        for value in event_entity_identities(entity, helper.rows):
            add(value)
    for row in [*helper.rows(asset.get("entities")), *helper.rows(graph.get("related_hosts"))]:
        add({**row, "host_name": row.get("host_name") or row.get("hostname")})
    for hint in helper.rows(graph.get("path_hints")):
        for side in ("src", "dst"):
            add({"ip": hint.get(f"{side}_ip"), "asset_id": hint.get(f"{side}_asset_id"), "host_name": hint.get(f"{side}_host")})
        for number in helper.array(hint.get("dst_ports")):
            port(hint.get("dst_ip"), number)
    for row in network_observations(graph, edr, helper.rows):
        for side in ("source", "destination"):
            ip = row.get(f"{side}_ip")
            if isinstance(ip, str) and ip:
                add({"ip": ip, "host_name": row.get(f"{side}_host")})
                port(ip, row.get(f"{side}_port"))
    return identities, ports


def target_references(evidence):
    identities, ports = observed_endpoints(evidence)
    compact = business("records").compact
    unique = {compact(item): item for item in identities}
    result = []
    for identity in (unique[key] for key in sorted(unique)):
        for port in (None, *sorted(ports.get(identity.get("ip"), set()))):
            target = {"ref": f"T{len(result) + 1:03}", **identity}
            if port is not None:
                target["port"] = port
            result.append(target)
            if len(result) == 100:
                return result
    return result


def indexed_path(value):
    return re.sub(r"\.([0-9]+)(?=\.|\[|$)", r"[\1]", value)


def edr_location(evidence, path):
    pattern = re.fullmatch(r"(assets|entities)\[([0-9]+)\]\.activity_segments\[([0-9]+)\]\.(.+)", indexed_path(path))
    if pattern:
        kind, asset, offset, rest = pattern.groups()
        edr = evidence["enriched_context"].get("edr_detail")
        entity = resolve_evidence(edr, f"{kind}[{asset}]")
        segment = resolve_evidence(entity, f"activity_segments[{offset}]")
        if isinstance(entity, dict) and isinstance(segment, dict):
            return entity, segment, rest
    return None


def primary_behavior(evidence, ref):
    location = edr_location(evidence, ref["field"]) if ref["source"] == "edr_detail" else None
    if location is None:
        return False
    entity, segment, remainder = location
    if (segment.get("scope") not in ("anchor", "linked", "anchor_entity")
            or not re.match(r"^(process_activities|processes|file_operations|network_connections|network_details|"
                            r"authentication_activities|other_activities|other_events)(?=\.|\[|$)", remainder)):
        return False
    helper = business("records")
    snapshot = evidence["event_snapshot"]
    primary = helper.object_value(helper.field(snapshot, "judgement_target", "primary_entity"))

    def same_asset(value):
        asset = entity.get("asset_id")
        return value not in (None, "") and asset not in (None, "") and str(value) == str(asset)

    if primary.get("asset_id") and entity.get("asset_id"):
        return same_asset(primary["asset_id"])
    if primary.get("ip") and any(f'ip:{primary["ip"]}' in helper.array(row.get("entity_refs"))
                                 for row in helper.rows(entity.get("activity_segments"))):
        return True
    return any(anchor.get("role") == "anchor" and (entity.get("entity_ref") and entity["entity_ref"] == anchor.get("entity_ref")
                                                    or same_asset(anchor.get("asset_id"))) for anchor in helper.rows(snapshot.get("entities")))


def stable_relation(evidence, ref):
    if ref["source"] == "graph":
        match = re.match(r"^(path_hints\[[0-9]+\])(?:\.|$)", indexed_path(ref["field"]))
        hint = resolve_evidence(evidence["enriched_context"].get("graph"), match[1]) if match else None
        return isinstance(hint, dict) and hint.get("relation") and hint.get("basis")
    location = edr_location(evidence, ref["field"]) if ref["source"] == "edr_detail" else None
    if location is None:
        return False
    _entity, segment, rest = location
    return segment.get("scope") == "linked" and rest.startswith("relation_basis") and segment.get("relation_basis")


def normalize_entities(output, evidence):
    helper = business("records")
    displays = {}
    for row in helper.rows(evidence["event_snapshot"].get("entities")):
        ref, name = row.get("entity_ref"), row.get("entity_display")
        if isinstance(ref, str) and re.fullmatch(r"E[0-9]+", ref):
            displays[ref] = name if ref not in displays and readable(name) else None

    def expand(parent, key, field=None):
        value = parent.get(key)
        if not isinstance(value, str):
            return
        text = without_guids(value)
        if not INTERNAL.search(text):
            return
        allowed = {item.start(1) + ref.start() for item in EXPLICIT.finditer(text) for ref in INTERNAL.finditer(item[1])}
        message = f"{field or key} 包含无法确定的内部实体引用"
        require(not LITERAL.search(value), message)

        def substitute(match):
            if text[match.start()] != "E":
                return match[0]
            before = value[match.start() - 1:match.start()] if match.start() else ""
            after = value[match.end():match.end() + 1]
            require(match.start() in allowed and not NATIVE_JOIN.search(before) and not NATIVE_JOIN.search(after)
                    and displays.get(match[0]), message)
            return displays[match[0]]

        parent[key] = INTERNAL.sub(substitute, value)

    def expand_rows(parent, name, keys):
        for index, row in enumerate(helper.rows(parent.get(name))):
            for key in keys:
                expand(row, key, f"{name}[{index}].{key}")

    for key in ("reasoning_summary", "uncertainty_notes"):
        expand(output, key)
    for name, keys in {"verified_facts": ("fact",), "key_claims": ("claim",), "counter_evidence": ("claim", "fact"),
                       "recommended_actions": ("action", "reason"), "findings": ("type", "description")}.items():
        expand_rows(output, name, keys)
    chain = helper.object_value(output.get("attack_chain_speculation"))
    expand(chain, "current_stage")
    expand_rows(chain, "observed_path", ("description",))
    expand_rows(chain, "possible_next_steps", ("description",))


def declares(value, snapshot, target):
    field = business("records").field
    terms = (snapshot.get("event_type"), target.get("claim_type"), field(target, "anchor_rule", "name"), field(target, "anchor_rule", "description"))
    return bool(DECLARATION.search(value)) or any(isinstance(term, str) and len(term.strip()) >= 4 and term.strip().lower() in value.lower() for term in terms)


def normalize_auth_fact(fact, evidence, field):
    helper = business("records")
    if fact["source"] != "edr_detail" or re.search(r"[\r\n]", fact["fact"]):
        return
    pattern = (r"(同一\s*EDR\s*活动片段中记录了来自\s*([0-9A-Fa-f:.]+)\s*的认证活动)[，,]\s*事件类型为\s*([A-Z][A-Z0-9_]*)"
               r"[，,]\s*(会话\s*ID\s*为\s*(\{[0-9A-Fa-f-]{36}\}|[A-Za-z0-9_-]{8,128})[。.]?)")
    match = re.fullmatch(pattern, fact["fact"])
    snapshot = evidence["event_snapshot"]
    if not match or not helper.ip(match[2]) or declares(match[3], snapshot, snapshot["judgement_target"]):
        return
    segments = []
    for kind in ("entities", "assets"):
        for index, entity in enumerate(helper.array(helper.field(evidence, "enriched_context", "edr_detail", kind))):
            for offset, segment in enumerate(helper.array(helper.field(entity, "activity_segments"))):
                path = f"{kind}[{index}].activity_segments[{offset}].authentication_activities"
                if primary_behavior(evidence, {"source": "edr_detail", "field": path}):
                    segments.append(segment)
    require(len(segments) == 1, f"{field} 的认证分类缺少唯一主实体活动段")
    rows = helper.rows(segments[0].get("authentication_activities"))
    require(sum(row.get("source_ip") == match[2] and row.get("event_type") == match[3] and row.get("session_id") == match[5]
                for row in rows) == 1, f"{field} 的认证分类缺少唯一同一条记录")
    fact["fact"] = f"{match[1]}，{match[4]}"


def nonempty(value):
    if isinstance(value, str):
        return bool(value.strip())
    if isinstance(value, (dict, list)):
        return bool(value)
    return value is not None


def observation_field(path):
    return isinstance(path, str) and not any(DECLARATION_KEYS.fullmatch(part) for part in re.split(r"[.\[\]]+", path))


FINDING_PLACEHOLDERS = {"无", "暂无", "未知", "待确认", "待核实", "不详", "无异常", "异常", "异常行为", "可疑",
                        "可疑异常", "攻击", "攻击行为", "已确认攻击", "真实告警", "误报", "其他", "na", "null", "undefined"}


def finding_text_key(value):
    if not isinstance(value, str):
        return ""
    return "".join(char for char in unicodedata.normalize("NFKC", value).casefold()
                   if not char.isspace() and not unicodedata.category(char).startswith(("P", "S")))


def validate_findings(findings, verdict, verify):
    require(isinstance(findings, list) and len(findings) <= 8, "findings 结构不符合合同")
    descriptions = set()
    confirmed = False
    for index, row in enumerate(findings):
        label = f"findings[{index}]"
        require(exact(row, ("type", "nature", "description", "evidence"))
                and readable(row["type"]) and len(row["type"]) <= 30 and not re.search(r"[\r\n]|(?:已确认攻击|可疑异常)\s*[:：]", row["type"])
                and readable(row["description"]) and len(row["description"]) <= 800
                and row["nature"] in ("已确认攻击", "可疑异常"), f"{label} 类型、说明或行为性质无效")
        kind, description = finding_text_key(row["type"]), finding_text_key(row["description"])
        require(kind and description and kind != description and kind not in FINDING_PLACEHOLDERS
                and description not in FINDING_PLACEHOLDERS and description not in descriptions,
                f"{label} 须说明具体行为及判断依据")
        descriptions.add(description)
        confirmed |= row["nature"] == "已确认攻击"
        require(isinstance(row["evidence"], list) and 1 <= len(row["evidence"]) <= 8, f"{label} 缺少本案观察证据")
        for ref in row["evidence"]:
            verify(ref, label, ("source", "field", "value"))
    require(not findings if verdict == "误报" else findings and confirmed == (verdict == "真实告警"),
            "findings 与结论不符：真实告警至少有一项已确认攻击，可疑至少有一项可疑异常，误报留空")


def validate_chain(chain, verdict, fact_ids):
    require(exact(chain, ("current_stage", "observed_path", "possible_next_steps", "supporting_evidence"))
            and isinstance(chain["observed_path"], list) and isinstance(chain["supporting_evidence"], list), "observed_path 结构不符合合同")
    require(not chain["observed_path"] if verdict == "误报" else chain["observed_path"], "observed_path 与研判结论不符")
    for index, node in enumerate(chain["observed_path"]):
        require(exact(node, ("description", "fact_refs")) and readable(node["description"]) and isinstance(node["fact_refs"], list)
                and node["fact_refs"] and all(ref in fact_ids for ref in node["fact_refs"]), f"observed_path[{index}] 缺少本案已验证的事实")
    require(all(ref in fact_ids for ref in chain["supporting_evidence"]), "observed_path 引用了未核实的事实")
    steps = chain["possible_next_steps"]
    require(isinstance(steps, list) and (1 <= len(steps) <= 3 if verdict == "真实告警" else not steps)
            and all(exact(step, ("technique", "technique_name", "description")) and all(readable(value) for value in step.values())
                    for step in steps), "possible_next_steps 与研判结论不符")


def validate_actions(actions, evidence):
    require(isinstance(actions, list) and len(actions) <= 2, "recommended_actions 最多两项")
    identities, ports = observed_endpoints(evidence)
    warnings = []
    for index, action in enumerate(actions):
        label = f"recommended_actions[{index}]"
        require(isinstance(action, dict) and readable(action.get("action")) and readable(action.get("reason"))
                and isinstance(action.get("target"), dict), f"{label} 缺少正文或处置目标")
        target = action["target"]
        endpoint = {key: value for key, value in target.items() if key != "port"}

        def matches(identity):
            return (all(str(identity.get(key, "")).lower() == value.lower() if key == "host_name" else identity.get(key) == value
                        for key, value in endpoint.items())
                    and ("port" not in target or target["port"] in ports.get(identity.get("ip"), set())))

        require((readable(endpoint.get("ip")) or readable(endpoint.get("asset_id")))
                and all(key in ("host_name", "ip", "asset_id") and readable(value) for key, value in endpoint.items())
                and any(matches(identity) for identity in identities), f"{label} 未在本案冻结证据中观察到同一目标和端口")
        if isinstance(action.get("priority"), str) and action["priority"] and action["priority"] not in ("P1", "P2", "P3"):
            warnings.append(f"{label} 的优先级无效")
    return warnings


def validate(judgement, evidence):
    output = copy.deepcopy(judgement)
    snapshot = evidence["event_snapshot"]
    target = snapshot["judgement_target"]
    require(exact(output, FIELDS), "研判结论字段与合同不符")
    verdict, score, primary = (output[key] for key in ("verdict", "confidence_score", "primary_claim"))
    require(output["unified_event_id"] == evidence["unified_event_id"] and verdict in VERDICTS, "研判事件身份或结论不符")
    require(unit(score) and not FORBIDDEN.search(business("records").compact(output)), "置信度或内容来源不符")
    require(exact(primary, ("type", "result")) and readable(target.get("claim_type")) and primary["type"] == target["claim_type"]
            and primary["result"] in ("支持", "反驳", "证据不足") and (primary["result"] != "支持" or verdict == "真实告警"),
            "primary_claim 与冻结目标或结论不符")
    normalize_entities(output, evidence)
    facts, claims, counter = (output[key] for key in ("verified_facts", "key_claims", "counter_evidence"))
    require(isinstance(facts, list) and len(facts) <= 8, "verified_facts 必须是最多八项的数组")
    fact_ids = set()
    for index, fact in enumerate(facts):
        label = f"verified_facts[{index}]"
        require(exact(fact, ("id", "fact", "source")) and isinstance(fact["id"], str) and re.fullmatch(r"F[0-9]{2,}", fact["id"])
                and fact["id"] not in fact_ids and fact["source"] in SOURCES and readable(fact["fact"]), f"{label} 的编号、来源或正文无效")
        normalize_auth_fact(fact, evidence, label)
        require(not declares(fact["fact"], snapshot, target), f"{label} 将事件或规则声明当成已验证事实")
        fact_ids.add(fact["id"])

    def verify(ref, label, keys):
        require(exact(ref, keys) and ref["source"] in SOURCES, f"{label} 的五源引用无效")
        observed = resolve_evidence(evidence["enriched_context"].get(ref["source"]), ref["field"])
        require(observed is not None and observed != "" and (not isinstance(observed, (dict, list)) or bool(observed))
                and observed == ref["value"], f"{label} 的原值无法与本案冻结证据核对")

    require(isinstance(claims, list), "key_claims 必须是数组")
    supporting = []
    for index, claim in enumerate(claims):
        label = f"key_claims[{index}]"
        require(exact(claim, ("claim", "result", "weight", "evidence")) and readable(claim["claim"]) and claim["result"] == "支持"
                and unit(claim["weight"]) and isinstance(claim["evidence"], list) and claim["evidence"], f"{label} 缺少有效的支持证据或判断")
        for ref in claim["evidence"]:
            verify(ref, label, ("source", "field", "value"))
        supporting.extend(claim["evidence"])
    validate_findings(output["findings"], verdict, verify)
    if primary["result"] == "支持":
        require(any(primary_behavior(evidence, ref) for ref in supporting), "key_claims 缺少主实体锚点或关联活动段的行为证据")
        require(target.get("claim_family") != "entity_relation" or any(stable_relation(evidence, ref) for ref in supporting),
                "key_claims 缺少具有稳定依据的实体关系证据")
    validate_chain(output["attack_chain_speculation"], verdict, fact_ids)
    require(isinstance(counter, list), "counter_evidence 必须是数组")
    for index, ref in enumerate(counter):
        label = f"counter_evidence[{index}]"
        verify(ref, label, ("claim", "fact", "source", "field", "value"))
        require(readable(ref["claim"]) and readable(ref["fact"]), f"{label} 缺少正文")
    uncertainty = output["uncertainty_notes"]
    completion = evidence.get("data_completeness")
    require(readable(output["reasoning_summary"]) and (uncertainty is None or readable(uncertainty)), "研判摘要或不确定性说明无效")
    require(verdict != "误报" or score >= 0.6 and not (type(completion) in (int, float) and completion < 1) or uncertainty is not None,
            "置信度偏低或取证不全，误报结论需要说明不确定性")
    require(output["rule_optimization_suggestions"] == [], "基础校验只接受空规则建议")
    warnings = validate_actions(output["recommended_actions"], evidence)
    return output, {"status": "passed_with_warnings" if warnings else "passed", "warnings": warnings}


def suggestion_key(value):
    return re.sub(r"\s+", "", unicodedata.normalize("NFKC", value)).lower().rstrip("。；;！!")


def suggestions(snapshot, outcome, evidence, result):
    value = outcome.get("suggestions")
    if value is None:
        return None
    helper = business("records")
    manifest = helper.object_value(helper.parsed(helper.field(snapshot, "files", "manifest.json")))
    threshold = snapshot.get("threshold")
    scope = evidence["enriched_context"]
    if (not unit(threshold) or not result["confidence_score"] < threshold or manifest.get("route") != "five_source"
            or manifest.get("incident_id") != evidence["unified_event_id"] or manifest.get("five_source_file") not in (None, "five-source-output.json")
            or not all(source in scope for source in SOURCES)):
        return {"status": "rejected", "reason": "rule_gate_closed"}
    items, reason = value.get("items"), value.get("no_suggestion_reason")
    if not isinstance(items, list) or len(items) > 2 or value.get("incident_id") != evidence["unified_event_id"]:
        return {"status": "rejected", "code": "INVALID_ENVELOPE"}
    if not items:
        detail = helper.field(reason, "detail")
        if (helper.field(reason, "kind") not in ("data_insufficient", "no_rule_issue", "no_safe_adjustment") or not readable(detail)
                or not re.search(r"[\u3400-\u9fff]", detail) or suggestion_key(detail) in PLACEHOLDERS | {"数据不足", "无问题", "没有合理改法"}):
            return {"status": "rejected", "code": "MISSING_SPECIFIC_EMPTY_REASON"}
    elif reason is not None:
        return {"status": "rejected", "code": "UNEXPECTED_NONEMPTY_REASON"}
    accepted, rejected, directions = [], [], set()
    registry = {ref["ref"]: ref for ref in helper.rows(snapshot.get("references")) if "ref" in ref}

    def valid_ref(ref):
        row = registry.get(ref)
        return (row and row.get("source") in SOURCES and observation_field(row.get("field"))
                and nonempty(resolve_evidence(scope.get(row["source"]), row["field"])))

    for index, item in enumerate(items):
        if (not exact(item, ("rule_level", "suggestion", "impact_scope", "evidence_refs"))
                or item["rule_level"] not in ("检测规则", "关联规则")
                or not all(readable(item[key]) and suggestion_key(item[key]) not in PLACEHOLDERS for key in ("suggestion", "impact_scope"))
                or suggestion_key(item["suggestion"]) in directions or not isinstance(item["evidence_refs"], list)
                or not item["evidence_refs"] or len(set(item["evidence_refs"])) != len(item["evidence_refs"])
                or not all(valid_ref(ref) for ref in item["evidence_refs"])):
            rejected.append(index)
            continue
        accepted.append(index)
        directions.add(suggestion_key(item["suggestion"]))
        result["rule_optimization_suggestions"].append({key: item[key] for key in ("rule_level", "suggestion", "impact_scope")})
    if items and not accepted:
        return {"status": "rejected", "code": "ALL_ITEMS_REJECTED"}
    return {"scope": "natural_language_suggestions", "status": "partial" if rejected else "pass",
            "candidate_count": len(items), "accepted_count": len(accepted), "rejected_count": len(rejected),
            "accepted_item_indices": accepted, "rejected_item_indices": rejected,
            "public_fields": ["rule_level", "suggestion", "impact_scope"], "values_preserved": True,
            "semantic_review": "requires_case_evidence_review_not_fully_automated"}
