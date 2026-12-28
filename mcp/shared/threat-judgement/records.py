"""从案内 SOC 告警和现有记录组装有边界的研判断据。"""

import ipaddress
import json
import math
import re
from datetime import datetime, timezone

from hep_lfx import business


EVENT_TIME = "ocsf.metadata.original_time"
EVENT_TOOL = "ai_soc_event__search_event"
INTENT = ("malicious", "whitelist", "indicator")
WEEK_MS = 604_800_000
TARGET_FIELDS = {"ip": "ocsf.device.ip.keyword", "hostname": "ocsf.device.hostname.keyword",
                 "user": "ocsf.actor.user.name.keyword", "asset": "ocsf.device.asset.uid.keyword"}


def compact(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def object_value(value):
    return value if isinstance(value, dict) else {}


def array(value):
    return value if isinstance(value, list) else []


def rows(value):
    return [item for item in array(value) if isinstance(item, dict)]


def field(value, *keys):
    for key in keys:
        if not isinstance(value, dict):
            return None
        value = value.get(key)
    return value


def first(*values):
    return next((value for value in values if value is not None and value != ""), None)


def text(value):
    if isinstance(value, str) and value.strip():
        return value.strip()
    if type(value) in (int, float) and math.isfinite(value):
        return str(value)
    return None


def ip(value):
    if isinstance(value, str):
        try:
            ipaddress.ip_address(value)
            return value
        except ValueError:
            pass
    return None


def positive(value):
    value = str(value)
    return int(value) if len(value) <= 16 and re.fullmatch(r"[1-9][0-9]*", value) and int(value) < 2**53 else None


def number(value):
    if type(value) in (int, float):
        return value
    if isinstance(value, str):
        try:
            return float(value)
        except ValueError:
            pass
    return None


def unique(values):
    return list(dict.fromkeys(values))


def sparse(value):
    return {key: item for key, item in value.items() if item is not None and item != ""}


def pick(value, keys):
    return sparse({key: field(value, key) for key in keys.split()})


def parsed(value):
    if not isinstance(value, str):
        return value
    try:
        return json.loads(value)
    except ValueError:
        return None


def collection(value, keys=("items", "records", "rows", "data")):
    if isinstance(value, list):
        return rows(value)
    return rows(next((field(value, key) for key in keys if isinstance(field(value, key), list)), None))


def account_name(value):
    return text(first(*(value.get(key) for key in ("account", "accountName", "userName", "username", "name"))))


def epoch(value, default=timezone.utc):
    if type(value) in (int, float) and math.isfinite(value):
        ms = value if value > 10_000_000_000 else value * 1000
        return ms if abs(ms) <= 8.64e15 else None
    if not isinstance(value, str) or not re.match(r"^[0-9]{4}-[0-9]{2}-[0-9]{2}(?:$|[T ])", value):
        return None
    try:
        date = datetime.fromisoformat(value.replace("Z", "+00:00").replace("z", "+00:00"))
        date = date if date.tzinfo else date.replace(tzinfo=default)
        return int(date.timestamp() * 1000)
    except (ValueError, OverflowError):
        return None


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def now():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def intel_request(value, disposition):
    return business("soc").request("correlate", "get_correlate_intel_check", {"value": value, "disposition": disposition})


def rule_request(rule_id):
    return business("soc").request("correlate", "get_correlate_reasoning_rules_by_rule_id", {"ruleId": rule_id})


def login_request(account, start, end):
    return business("soc").request("graph", "get_graph_lm_login_sequence", {"account": account, "windowStart": start, "windowEnd": end})


def flow_request(source, destination, start):
    return business("soc").request("graph", "get_graph_flow_host_pair_ports", {"srcIp": source, "dstIp": destination, "timeFrom": start})


def asset_request(asset_id, name):
    soc = business("soc")
    return soc.request(soc.ASSET_OPERATIONS[name], name, {"assetId": asset_id})


def alert_fields(alert):
    ocsf = object_value(alert.get("ocsf"))
    evidence_rows = rows(ocsf.get("evidences"))
    evidence = evidence_rows[0] if evidence_rows else object_value(ocsf.get("evidences"))
    triggering = object_value(alert.get("triggering_event"))
    raw = object_value(triggering.get("raw"))
    embedded = object_value(parsed(ocsf.get("raw_data")))
    win = object_value(first(field(embedded, "data", "win", "eventdata"), field(raw, "data", "win", "eventdata"),
                             field(embedded, "win", "eventdata")))
    return ocsf, evidence, triggering, raw, embedded, win


def normalize(alert):
    ocsf, evidence, triggering, raw, embedded, win = alert_fields(alert)
    edr = object_value(embedded.get("edr"))
    source = object_value(first(evidence.get("src_endpoint"), ocsf.get("src_endpoint")))
    target = object_value(first(evidence.get("dst_endpoint"), ocsf.get("dst_endpoint")))
    fields, device = object_value(evidence.get("data")), object_value(ocsf.get("device"))
    actor = object_value(evidence.get("actor"))
    process = object_value(first(actor.get("process"), ocsf.get("process")))
    parent = object_value(first(process.get("parent_process"), process.get("parent")))
    user = object_value(first(process.get("user"), actor.get("user"), field(ocsf, "actor", "user")))
    time = epoch(first(field(embedded, "metadata", "original_time"), field(ocsf, "metadata", "original_time"),
                       win.get("utcTime"), win.get("systemTime"), raw.get("timestamp"), field(ocsf, "finding_info", "created_time"),
                       ocsf.get("time"), alert.get("created_at")))
    return {"id": text(first(alert.get("triggering_event_id"), triggering.get("id"), raw.get("id"), raw.get("event_id"),
                             win.get("eventRecordID"), win.get("eventRecordId"))),
            "alertId": text(first(alert.get("alert_id"), alert.get("alertId"), alert.get("id"))),
            "source": text(first(alert.get("source"), field(ocsf, "metadata", "product", "name"), "UNKNOWN")),
            "time": time, "type": first(alert.get("alert_type"), alert.get("alert_type_code"), ocsf.get("activity_name"), ocsf.get("class_name")),
            "severity": alert.get("severity"), "ruleId": first(alert.get("rule_id"), raw.get("rule_id"), fields.get("rule_id")),
            "asset": positive(first(alert.get("affected_asset_id"), alert.get("affectedAssetId"), field(device, "asset", "uid"), embedded.get("asset_id"))),
            "host": text(first(device.get("hostname"), device.get("name"))), "hostIp": ip(device.get("ip")),
            "from": ip(first(alert.get("source_ip"), alert.get("sourceIp"), source.get("ip"), raw.get("src_ip"))),
            "to": ip(first(alert.get("destination_ip"), alert.get("destinationIp"), target.get("ip"), raw.get("host"), win.get("destinationIp"))),
            "fromPort": first(source.get("port"), raw.get("src_port")), "toPort": first(target.get("port"), raw.get("dst_port"), win.get("destinationPort")),
            "protocol": first(field(ocsf, "connection_info", "protocol_name"), win.get("protocol"), raw.get("protocol")),
            "networkSession": first(field(ocsf, "connection_info", "uid"), field(ocsf, "connection_info", "session_id"),
                                    fields.get("network_session_id"), fields.get("flow_id"), raw.get("network_session_id"), raw.get("flow_id")),
            "authSession": first(fields.get("authentication_session_id"), fields.get("logon_id"), win.get("logonGuid"),
                                 win.get("targetLogonId"), win.get("subjectLogonId"), raw.get("authentication_session_id")),
            "result": first(fields.get("result"), fields.get("outcome"), win.get("result"), win.get("status"), raw.get("result"), raw.get("outcome")),
            "image": first(process.get("path"), field(process, "file", "path"), win.get("image"),
                           edr.get("process_file_path"), process.get("name"), field(process, "file", "name")),
            "cmd": first(process.get("cmd_line"), process.get("cmdline"), process.get("command_line"), win.get("commandLine")),
            "uid": text(first(process.get("uid"), process.get("guid"), win.get("processGuid"))),
            "pid": text(first(process.get("pid"), win.get("processId"), edr.get("process_pid"))),
            "parentImage": first(parent.get("path"), field(parent, "file", "path"), win.get("parentImage"), edr.get("parent_process_file_path"), parent.get("name")),
            "parentCmd": first(parent.get("cmd_line"), parent.get("cmdline"), parent.get("command_line"), win.get("parentCommandLine")),
            "parentUid": text(first(parent.get("uid"), parent.get("guid"), win.get("parentProcessGuid"))),
            "parentPid": text(first(parent.get("pid"), win.get("parentProcessId"), edr.get("parent_process_pid"))),
            "user": text(first(user.get("name"), user.get("uid"), win.get("user"), edr.get("process_user"))),
            "pathname": first(win.get("targetFilename"), win.get("targetFileName"), fields.get("file_path")),
            "fileOperation": first(fields.get("operation"), alert.get("alert_type"), ocsf.get("activity_name")),
            "hashes": [item for item in array(win.get("hashes")) if isinstance(item, str)],
            "request": first(fields.get("url_path"), raw.get("url_path")),
            "disposition": first(field(ocsf, "unmapped", "safeline", "disposition"), raw.get("action")),
            "techniques": unique(item for item in array(alert.get("technique")) if isinstance(item, str))}


def anchor_entities(incident):
    identities = {}

    def add(kind, raw):
        value = text(positive(raw)) if kind == "asset" else ip(raw) if kind == "ip" else text(raw)
        if not value:
            return
        key = kind, value.lower() if kind == "hostname" else value
        if key in identities:
            return
        entity = {"entity_ref": f"E{len(identities) + 1}", "entity_type": kind, "value": value, "role": "anchor",
                  "entity_display": f"资产 {value}" if kind == "asset" else value, "aliases": []}
        if kind == "asset":
            entity["asset_id"] = value
        identities[key] = entity

    for key in ("affectedAssetId", "attackerAssetId"):
        add("asset", incident.get(key))
    for key in ("sourceIp", "targetIp", "attackerIp"):
        add("ip", incident.get(key))
    add("user", incident.get("account"))
    declared = rows(parsed(first(incident.get("entitiesJson"), incident.get("entities_json"), incident.get("entities"))))
    for item in declared:
        kind = str(first(item.get("type"), item.get("entityType"))).upper()
        if kind == "ASSET":
            add("asset", first(item.get("assetId"), item.get("asset_id"), item.get("id")))
        elif kind in ("IP", "IP_ADDRESS"):
            add("ip", first(item.get("ip"), item.get("value")))
        elif kind in ("HOST", "HOSTNAME"):
            add("hostname", first(item.get("hostname"), item.get("name"), item.get("value")))
        elif kind in ("USER", "ACCOUNT"):
            add("user", first(item.get("account"), item.get("username"), item.get("name")))
    if len(identities) > 100:
        raise ValueError("TooManyAnchorEntities")
    return list(identities.values())


def begin(incident, alerts):
    records = [{**normalize(alert), "origin": "contributing_alert"} for alert in alerts]
    times = sorted(row["time"] for row in records if row["time"] is not None)
    start = times[0] if times else epoch(first(incident.get("firstSeenTime"), incident.get("first_seen_time"), incident.get("firstSeen")))
    end = times[-1] if times else epoch(first(incident.get("lastSeenTime"), incident.get("last_seen_time"), incident.get("lastSeen")))
    if start is None or end is None or end < start:
        raise ValueError("InvalidEvidenceTime")
    claim = text(first(incident.get("incidentType"), incident.get("incident_type"), incident.get("title"), incident.get("name")))
    if not claim:
        raise ValueError("MissingThreatType")
    entities = anchor_entities(incident)
    asset_ids = [int(entity["asset_id"]) for entity in entities if entity["entity_type"] == "asset"]
    rule_id = positive(first(incident.get("correlationRuleId"), incident.get("reasoningRuleId"), incident.get("ruleId")))
    data = {"incident": incident, "records": records, "start": start, "end": max(start + 1, end), "claim_type": claim,
            "entities": entities, "rule_id": rule_id, "behavior": [], "accounts": [], "pairs": [], "indicators": []}
    requests = ([rule_request(rule_id)] if rule_id else [])
    requests.extend(asset_request(asset_id, name) for asset_id in asset_ids for name in business("soc").ASSET_OPERATIONS)
    return data, requests


def response_data(reply):
    if field(reply, "status") == "success":
        result = reply.get("result")
        return field(result, "data") if number(field(result, "code")) == 200 else result
    return None


def entity_assets(data):
    return [entity for entity in data["entities"] if entity["entity_type"] == "asset"]


def alias_targets(data, get):
    aliases = {}
    for entity in entity_assets(data):
        detail = object_value(get(asset_request(int(entity["asset_id"]), "get_soc_asset_by_asset_id")))
        if positive(first(detail.get("assetId"), detail.get("asset_id"), detail.get("id"))) != int(entity["asset_id"]):
            continue
        address = ip(first(detail.get("ip"), detail.get("ipAddress")))
        host = text(first(detail.get("hostname"), detail.get("hostName")))
        for kind, value in (("ip", address), ("hostname", host)):
            if value:
                entity["aliases"].append({"type": kind, "value": value})
                aliases.setdefault((kind, value.lower()), []).append(entity)
        entity["entity_display"] = " / ".join(filter(None, (host, address, f'资产 {entity["asset_id"]}')))
    data["entities"] = [entity for entity in data["entities"] if len(aliases.get((entity["entity_type"], entity["value"].lower()), [])) != 1]
    targets = []
    for entity in data["entities"]:
        targets.append((TARGET_FIELDS[entity["entity_type"]], entity["value"]))
        targets.extend((TARGET_FIELDS[alias["type"]], alias["value"]) for alias in entity["aliases"])
    return unique(targets)


def plan_behavior(data, reply):
    get = lambda request: response_data(reply(request))
    targets = alias_targets(data, get)
    start, end = data["start"], data["end"]
    window = end - start
    slices = min(12, math.floor(window / 3_600_000) + 1)
    accounts = {}
    for entity in entity_assets(data):
        value = get(asset_request(int(entity["asset_id"]), "get_graph_identity_asset_accounts"))
        names = sorted({name for item in collection(value, ("accounts", "items", "records", "data")) if (name := account_name(item))})[:5]
        for name in names:
            accounts.setdefault(name, []).append(entity["entity_ref"])
    data["accounts"] = [{"name": name, "refs": refs} for name, refs in accounts.items()]
    request = business("soc").request
    for index in range(slices):
        time_range = {"from": iso(start + math.floor(window * index / slices + 0.5)),
                      "to": iso(start + math.floor(window * (index + 1) / slices + 0.5))}
        for key, value in targets:
            data["behavior"].append(request("event", "search_event", {"body": {"timeRange": time_range, "timeField": EVENT_TIME,
                "filters": [{"field": key, "op": "eq", "value": value}], "sort": [{"field": EVENT_TIME, "order": "asc"}], "size": 10, "from": 0}}))
        if len(data["behavior"]) >= 120:
            break
    data["behavior"] = data["behavior"][:120]
    return [*data["behavior"], *(login_request(name, start - WEEK_MS, end) for name in accounts)]


async def read_event_pages(payload, read, budget=30):
    hits, ids = [], set()
    body = payload["args"]["body"]
    size, offset, complete, status = body["size"], 0, False, "budget_limited"
    while offset < budget:
        count_requested = min(size, budget - offset)
        reply = await read({**payload, "args": {"body": {**body, "from": offset, "size": count_requested}}})
        if reply.get("error_type") == "SocReadTruncated" and size > 1:
            size = max(1, size // 2)
            continue
        data = object_value(response_data(reply))
        page = field(data, "hits", "hits") if isinstance(data.get("hits"), dict) else data.get("hits")
        if not isinstance(page, list) or len(page) > count_requested or any(not isinstance(item, dict) for item in page):
            status = reply.get("error_type", "UnrecognizedEventResponse")
            break
        total = data.get("total", field(data, "hits", "total"))
        count = number(total.get("value") if isinstance(total, dict) else total)
        exact = count is not None and 0 <= count < 2**53 and count == int(count) and (not isinstance(total, dict) or total.get("relation") == "eq")
        if exact and count < offset + len(page):
            status = "InconsistentEventCount"
            break
        stable = [identity for item in page if (identity := text(first(item.get("_id"), item.get("id"), field(item, "_source", "id"))))]
        if len(stable) != len(set(stable)) or ids.intersection(stable):
            status = "RepeatedEventPage"
            break
        hits.extend(page)
        ids.update(stable)
        offset += len(page)
        if (offset >= count if exact else len(page) < size and offset < budget):
            complete, status = True, "complete"
            break
        if not page:
            status = "MissingEventPage"
            break
    return {"status": "success" if status in ("complete", "budget_limited") else "error",
            "result": {"hits": hits, "complete": complete, "status": status}}


def owner(data, record):
    for entity in entity_assets(data):
        if int(entity["asset_id"]) == record["asset"]:
            return entity
    matched = []
    for entity in data["entities"]:
        kind, value = entity["entity_type"], entity["value"]
        hostname = (record["host"] or "").lower()
        if (kind == "user" and record["user"] == value
                or kind == "hostname" and hostname == value.lower()
                or kind == "ip" and first(record["hostIp"], record["to"]) == value
                or kind == "asset" and any(alias["value"] == record["hostIp"] if alias["type"] == "ip"
                                          else alias["value"].lower() == hostname for alias in entity["aliases"])):
            matched.append(entity)
    return matched[0] if len(matched) == 1 else None


def search_records(data, reply):
    for query in data["behavior"]:
        expected = query["args"]["body"]["filters"][0]
        for hit in rows(field(reply(query), "result", "hits")):
            source = object_value(first(hit.get("_source"), object_value(hit.get("source")) if isinstance(hit.get("source"), dict) else None, hit))
            ocsf = object_value(source.get("ocsf"))
            record = normalize({"ocsf": ocsf, "source": first(field(ocsf, "metadata", "product", "name"), source.get("source"),
                                                               hit.get("_index"), "event_store"),
                                "created_at": source.get("@timestamp"), "triggering_event_id": first(hit.get("_id"), hit.get("id"), source.get("id")),
                                "triggering_event": {"raw": source}})
            if record["time"] is None or not data["start"] <= record["time"] <= data["end"]:
                continue
            observed = {TARGET_FIELDS["asset"]: str(record["asset"] or ""), TARGET_FIELDS["ip"]: record["hostIp"],
                        TARGET_FIELDS["hostname"]: record["host"], TARGET_FIELDS["user"]: record["user"]}
            if observed.get(expected["field"]) == expected["value"]:
                yield {**record, "origin": "anchor_event_search"}


def process_link(first_record, second_record):
    first_uid = first_record["uid"]
    first_time, second_time = first_record["time"], second_record["time"]
    return (bool(first_record.get("entity")) and first_record["entity"] == second_record.get("entity")
            and (first_uid and first_uid == second_record["parentUid"]
                 or first_record["pid"] and not first_uid and not second_record["parentUid"]
                 and first_record["pid"] == second_record["parentPid"] and first_time is not None and second_time is not None
                 and 0 <= second_time - first_time <= 30 * 60_000))


def scoped_records(data, reply):
    deduplicated = {}
    for record in [*data["records"], *search_records(data, reply)]:
        entity = owner(data, record)
        record["entity"] = entity["entity_ref"] if entity else None
        if record["origin"] != "contributing_alert" and entity is None:
            continue
        signature = ["alert", record["alertId"]] if record["alertId"] else pick(record, "time type from to uid pid authSession request cmd pathname result")
        key = compact([record["source"], first(record["asset"], record["hostIp"], record["host"]), first(record["id"], signature)])
        deduplicated.setdefault(key, record)
    records = list(deduplicated.values())
    alerts = [row for row in records if row["origin"] == "contributing_alert"]
    linked = {id(row): row for row in alerts if row["entity"] and (row["uid"] or row["pid"])}
    for _ in range(2):
        seeds = list(linked.values())
        for row in records:
            if any(process_link(seed, row) or process_link(row, seed) for seed in seeds):
                linked[id(row)] = row
    related = [row for row in records if row["origin"] != "contributing_alert"]
    related.sort(key=lambda row: id(row) not in linked)
    return [*alerts, *related][:120]


def plan_corroboration(data, reply):
    data["records"] = scoped_records(data, reply)
    pairs, indicators = {}, {}

    def note(value, refs):
        address = ip(value)
        if address:
            indicators[address] = unique([*indicators.get(address, []), *refs])

    for entity in data["entities"]:
        refs = [entity["entity_ref"]]
        if entity["entity_type"] == "ip":
            note(entity["value"], refs)
        for alias in entity["aliases"]:
            if alias["type"] == "ip":
                note(alias["value"], refs)
    for row in data["records"]:
        source, destination, entity = row["from"], row["to"], row["entity"]
        refs = [entity] if entity else []
        note(source, refs)
        note(destination, refs)
        if not source or not destination or source == destination or (not entity and row["origin"] != "contributing_alert"):
            continue
        pair = pairs.setdefault((source, destination), {"from": source, "to": destination, "ports": [], "refs": []})
        port = positive(row["toPort"])
        if port and port <= 65535 and port not in pair["ports"]:
            pair["ports"].append(port)
        pair["refs"] = unique([*pair["refs"], *refs])
    data["pairs"] = list(pairs.values())[:20]
    data["indicators"] = [{"value": value, "refs": refs} for value, refs in list(indicators.items())[:20]]
    return [*(flow_request(pair["from"], pair["to"], iso(data["start"])) for pair in data["pairs"]),
            *(intel_request(item["value"], disposition) for item in data["indicators"] for disposition in INTENT)]


def network(row):
    return sparse({"source_ip": row["from"], "destination_ip": row["to"], "source_port": row["fromPort"],
                   "destination_port": row["toPort"], "protocol": row["protocol"], "network_session_id": row["networkSession"],
                   "action": row["disposition"], "request": row["request"]})


def activities(records):
    activity = {key: [] for key in ("process_activities", "file_operations", "authentication_activities", "network_details", "other_activities")}
    for row in records:
        common = sparse({"source_record_id": row["id"], "contributing_alert_id": row["alertId"], "source": row["source"],
                         "observed_at": iso(row["time"]) if row["time"] is not None else None, "event_type": row["type"], "account": row["user"]})

        def entry(name, value):
            activity[name].append({**sparse(value), **common})

        if row["image"] or row["cmd"]:
            entry("process_activities", {"command_line": row["cmd"], "process_image": row["image"], "process_guid": row["uid"],
                                         "pid": row["pid"], "parent_process_image": row["parentImage"], "parent_command_line": row["parentCmd"],
                                         "parent_process_guid": row["parentUid"], "parent_pid": row["parentPid"]})
        if row["pathname"]:
            entry("file_operations", {"path": row["pathname"], "operation": row["fileOperation"], "hashes": row["hashes"]})
        if row["authSession"] or (row["user"] and re.search(r"logon|login|auth|登录|认证", str(row["type"]), re.IGNORECASE)):
            entry("authentication_activities", {"result": row["result"], "authentication_session_id": row["authSession"],
                                                "source_ip": row["from"], "destination_ip": row["to"]})
        if row["from"] or row["to"]:
            entry("network_details", network(row))
        if row["result"] and not row["authSession"]:
            entry("other_activities", {"result": row["result"], "severity": row["severity"]})
    return activity


def enrich_asset(entity, get):
    asset_id = int(entity["asset_id"])

    def details(name):
        return get(asset_request(asset_id, name))

    detail = object_value(details("get_soc_asset_by_asset_id"))
    identified = positive(first(detail.get("assetId"), detail.get("asset_id"), detail.get("id"))) == asset_id
    importance = field(details("get_soc_asset_importance"), "importance")
    tags = unique(item for item in [*array(parsed(detail.get("tagsJson"))), detail.get("assetType")] if isinstance(item, str))[:20]
    business_systems = collection(details("get_soc_asset_biz_systems"), ("systems", "bizSystems", "items", "records", "data"))
    collectors = collection(details("get_ingest_devices_by_asset_by_asset_id"), ("devices", "items", "records", "data"))
    return sparse({"entity_ref": entity["entity_ref"], "asset_id": entity["asset_id"],
                   "hostname": text(first(detail.get("hostname"), detail.get("hostName"), detail.get("host_name"), detail.get("name"))) if identified else None,
                   "ip": ip(first(detail.get("ip"), detail.get("ipAddress"), detail.get("ip_address"))) if identified else None,
                   "asset_criticality": importance if importance != "unknown" else None,
                   "asset_owner": text(first(detail.get("opsOwnerName"), detail.get("ownerName"))) if identified else None,
                   "business_system": [pick(row, "id name systemName bizSystemName importance") for row in business_systems[:20]],
                   "exposure": first(detail.get("exposure"), detail.get("internetExposed")) if identified else None,
                   "tags": tags if identified else None, "maintenance_window": detail.get("maintenanceWindow") if identified else None,
                   "collectors": [pick(row, "deviceType deviceName enabled status") for row in collectors[:12]]})


def login_records(data, get):
    logins = {}
    start, end = data["start"] - WEEK_MS, data["end"]
    for account in data["accounts"]:
        name = account["name"]
        for row in collection(get(login_request(name, start, end)), ("items", "records", "sequence", "data")):
            found_name = account_name(row)
            if found_name and found_name != name:
                continue
            timestamp = epoch(first(row.get("tsEpochMs"), row.get("timestamp_epoch_ms"), row.get("timestamp")))
            if timestamp is None or not start <= timestamp <= end:
                continue
            identity = sparse({"account": name, "source_ip": ip(first(row.get("srcIp"), row.get("source_ip"))),
                               "destination_ip": ip(first(row.get("dstIp"), row.get("destination_ip"))),
                               "destination_host": text(first(row.get("dstHost"), row.get("destination_host"))),
                               "destination_port": first(row.get("dstPort"), row.get("destination_port"))})
            key = compact(identity)
            prior = logins.get(key, {})
            logins[key] = {**identity, "entity_refs": account["refs"], "first_seen_epoch_ms": min(timestamp, prior.get("first_seen_epoch_ms", timestamp)),
                           "last_seen_epoch_ms": max(timestamp, prior.get("last_seen_epoch_ms", timestamp)),
                           "occurrence_count": 1 + prior.get("occurrence_count", 0)}
    return list(logins.values())[:100]


def firewall_records(pair, data, get):
    source, destination = pair["from"], pair["to"]
    for row in collection(get(flow_request(source, destination, iso(data["start"]))), ("items", "flows", "records")):
        returned_source, returned_target = first(row.get("srcIp"), row.get("src_ip")), first(row.get("dstIp"), row.get("dst_ip"))
        port = first(row.get("dstPort"), row.get("dst_port"))
        start, end = first(row.get("firstSeenEpoch"), row.get("firstSeen")), first(row.get("lastSeenEpoch"), row.get("lastSeen"))
        first_seen, last_seen = epoch(first(start, end)), epoch(first(end, start))
        if (returned_source and returned_source != source or returned_target and returned_target != destination
                or pair["ports"] and number(port) not in pair["ports"]
                or (start is not None or end is not None) and (first_seen is None or last_seen is None
                    or last_seen < first_seen or last_seen < data["start"] or first_seen > data["end"])):
            continue
        passes, blocks = first(row.get("passCount"), row.get("pass_count")), first(row.get("blockCount"), row.get("block_count"))
        has_pass, has_block = (number(passes) or 0) > 0, (number(blocks) or 0) > 0
        action = "mixed" if has_pass and has_block else "pass" if has_pass else "block" if has_block else None
        yield sparse({"source_ip": source, "destination_ip": destination, "source_port": first(row.get("srcPort"), row.get("src_port")),
                      "destination_port": port, "protocol": row.get("protocol"), "action": first(row.get("action"), row.get("decision"), action),
                      "pass_count": passes, "block_count": blocks, "first_seen": start, "last_seen": end, "entity_refs": pair["refs"]})


def observed_indicators(data, get):
    for item in data["indicators"]:
        matches, negatives = [], 0
        for disposition in INTENT:
            result = get(intel_request(item["value"], disposition))
            flags = [result, *(field(result, key) for key in ("hit", "matched", "exists", "found"))]
            if any(flag is True for flag in flags):
                matches.append({"disposition": disposition, "data": True if result is True else
                                pick(result, "hit matched exists found type value source name reason description severity score confidence")})
            elif any(flag is False for flag in flags):
                negatives += 1
        yield sparse({"indicator_type": "ip", "value": item["value"], "entity_refs": item["refs"],
                      "intel_hit": True if matches else False if negatives == len(INTENT) else None,
                      "matches": matches or None})


def assemble(data, reply, incident, alert_count, corroboration):
    get = lambda request: response_data(reply(request))
    bound_assets = entity_assets(data)
    asset = [enrich_asset(entity, get) for entity in bound_assets]
    topology = []
    for entity in bound_assets:
        detail = get(asset_request(int(entity["asset_id"]), "get_graph_enrich_topology_by_asset_id"))
        for row in collection(detail, ("relations", "edges", "neighbors", "items", "records", "data"))[:10]:
            topology.append({**pick(row, "type relation sourceIp destinationIp sourceHost destinationHost nodeType"), "entity_ref": entity["entity_ref"]})
    edr = []
    for entity in data["entities"]:
        selected = [row for row in data["records"] if row.get("entity") == entity["entity_ref"]]
        if selected:
            refs = [entity["entity_ref"]]
            if entity["entity_type"] == "ip":
                refs.append(f'ip:{entity["value"]}')
            edr.append({**pick(entity, "entity_ref entity_display asset_id"), "activity_segments": [
                {"scope": "anchor_entity", "entity_refs": refs, **activities(selected)}]})
    firewall = [row for pair in data["pairs"] for row in list(firewall_records(pair, data, get))[:6]]
    alerts = [row for row in data["records"] if row["origin"] == "contributing_alert"]
    probes = [sparse({**network(row), "observed_at": iso(row["time"]) if row["time"] is not None else None,
                      "alert_id": row["alertId"], "source": row["source"], "techniques": row["techniques"]})
              for row in alerts if row["from"] or row["to"]]
    hints = [{"src_ip": pair["from"], "dst_ip": pair["to"], "dst_ports": pair["ports"], "entity_refs": pair["refs"],
              "relation": "记录中共同出现的来源与目的端点", "basis": "同一条已核对的告警或行为记录"} for pair in data["pairs"]]
    related = [pick(row, "asset_id hostname ip") for row in asset]
    context = {"graph": {"firewall_sessions": firewall, "ids_probe_alerts": probes, "path_hints": hints, "related_hosts": related,
                         "topology": topology, "login_sequence": login_records(data, get)},
               "edr_detail": {"assets": edr}, "asset": {"entities": asset},
               "threat_intel": {"indicators": list(observed_indicators(data, get))}, "history": {"records": []}}
    target = {"claim_family": "incident_declared_threat", "claim_type": data["claim_type"], "target_source": "soc_incident"}
    if data["rule_id"]:
        rule = object_value(get(rule_request(data["rule_id"])))
        rule_id = positive(first(rule.get("ruleId"), rule.get("rule_id"), rule.get("id")))
        anchor = {"rule_id": data["rule_id"]}
        if rule_id == data["rule_id"]:
            anchor.update(sparse({"name": first(rule.get("name"), rule.get("ruleName")), "description": rule.get("description")}))
        target["anchor_rule"] = anchor
    evidence = {"unified_event_id": incident, "event_snapshot": {"event_type": data["claim_type"],
                "time_range": [iso(data["start"]), iso(data["end"])], "entities": data["entities"], "judgement_target": target},
                "enriched_context": context, "data_completeness": completeness(data, reply, alerts, alert_count, corroboration)}
    audit = {"resolved_alerts": len(alerts), "referenced_alerts": alert_count,
             "event_search": [{"query": query["args"], "status": field(reply(query), "result", "status") or "no_receipt"} for query in data["behavior"]],
             "verdict_history": "same_case_history_unavailable"}
    return evidence, audit


def completeness(data, reply, alerts, alert_count, corroboration):
    def ratio(queries, success):
        return sum(1 for query in queries if success(reply(query))) / len(queries) if queries else 0

    def confirmed(value):
        return field(value, "status") == "success"

    assets = entity_assets(data)
    operations = business("soc").ASSET_OPERATIONS
    graph = [asset_request(int(entity["asset_id"]), name) for entity in assets for name, alias in operations.items() if alias == "graph"]
    graph.extend(login_request(item["name"], data["start"] - WEEK_MS, data["end"]) for item in data["accounts"])
    graph.extend(query for query in corroboration if query["resource"] == "ai_soc_graph")
    inventory = [asset_request(int(entity["asset_id"]), name) for entity in assets for name, alias in operations.items() if alias != "graph"]
    intel = [query for query in corroboration if query["resource"] == "ai_soc_correlate"]
    edr_ratio = (min(1, len(alerts) / max(alert_count, 1)) + ratio(data["behavior"], lambda row: field(row, "result", "complete") is True)) / 2
    score = edr_ratio * 0.30 + ratio(graph, confirmed) * 0.25 + ratio(inventory, confirmed) * 0.15 + ratio(intel, confirmed) * 0.15
    return math.floor(score * 100 + 0.5) / 100
