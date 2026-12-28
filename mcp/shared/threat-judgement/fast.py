"""按已经登记的名单判定快路径，证据冲突和缺失交由完整研判。"""

import ipaddress
import re
from datetime import timedelta, timezone

from hep_lfx import business


INTEL_PAGE_SIZE = 200
DIRECT = {
    "sourceIp": ("IP", "SRC_IP"), "source_ip": ("IP", "SRC_IP"), "attackerIp": ("IP", "SRC_IP"),
    "targetIp": ("IP", "DEST_IP"), "destination_ip": ("IP", "DEST_IP"), "destinationIp": ("IP", "DEST_IP"),
    "affectedAssetId": ("ASSET_ID", "ASSET_ID"), "affected_asset_id": ("ASSET_ID", "ASSET_ID"),
    "domain": ("DOMAIN", None), "url": ("URL", None), "file_hash": ("HASH", None),
    "sha256": ("HASH", None), "md5": ("HASH", None),
}
ALIASES = {"IP_ADDRESS": "IP", "IP": "IP", "DOMAIN": "DOMAIN", "DOMAIN_NAME": "DOMAIN", "URL": "URL", "HASH": "HASH",
           "FILE_HASH": "HASH", "ASSET": "ASSET_ID", "USER": "USERNAME"}
TYPES = {2: "IP", 6: "URL", 8: "HASH"}
OBSERVABLE = {"ip": "IP", "domain": "DOMAIN", "url": "URL", "url_string": "URL", "md5": "HASH", "sha1": "HASH", "sha256": "HASH", "sha512": "HASH"}
ROLE_KINDS = ("SRC_IP", "DEST_IP", "IP_CIDR")
CHILDREN = ("file", "process", "actor", "http_request", "dns", "query")
LOCAL_TIME = timezone(timedelta(hours=8))


def alert_ids(incident):
    records = business("records")
    raw = records.parsed(records.first(*(incident.get(key) for key in ("contributingAlertsJson", "contributing_alerts_json",
                                                                        "contributingAlerts", "contributing_alerts"))))
    rows = raw if isinstance(raw, list) else records.array(records.first(records.field(raw, "items"), records.field(raw, "alerts")))
    identities = (records.first(row.get("alertId"), row.get("alert_id"), row.get("id")) if isinstance(row, dict) else row for row in rows)
    return records.unique(str(item) for item in identities if (isinstance(item, str) and item)
                          or (type(item) is int and -2**53 < item < 2**53))


def normalize(kind, value):
    if not isinstance(value, str) or not value.strip():
        raise ValueError("名单值为空")
    value = value.strip()
    if kind == "IP":
        return ipaddress.ip_address(value).compressed
    if kind == "DOMAIN":
        if re.search(r"[#/:?@\\\s%]", value):
            raise ValueError("无效的名单域名")
        domain = value.rstrip(".").encode("idna").decode("ascii").lower()
        if len(domain) > 253 or any(not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?", part) for part in domain.split(".")):
            raise ValueError("无效的名单域名")
        return domain
    if kind == "URL":
        parts = re.fullmatch(r"(https?)://(\[[^\]]+\]|[^/:?#@\\]+)(?::([0-9]+))?([/?#].*)?", value, re.IGNORECASE)
        if parts is None or parts[3] is not None and int(parts[3]) > 65535:
            raise ValueError("无效的名单 URL")
        host = parts[2]
        if host.startswith("["):
            host = f"[{normalize('IP', host[1:-1])}]"
        elif business("records").ip(host):
            host = normalize("IP", host)
        else:
            host = normalize("DOMAIN", host)
        tail = re.sub(r"\?(?=#|$)", "", (parts[4] or "").removesuffix("#"), count=1)
        port = f":{int(parts[3])}" if parts[3] else ""
        return f"{parts[1].lower()}://{host}{port}{tail}"
    if kind == "HASH":
        if len(value) in (32, 40, 64, 128) and re.fullmatch(r"[a-fA-F0-9]+", value):
            return value.lower()
        raise ValueError("无效的名单哈希")
    if kind in ("ASSET_ID", "USERNAME"):
        return value
    raise ValueError("名单类型不受支持")


def walk_indicators(node, path, add):
    records = business("records")
    for key, value in node.items():
        child = f"{path}.{key}"
        if key in ("hashes", "hash"):
            for index, item in enumerate(value if isinstance(value, list) else [value]):
                add("HASH", item.get("value") if isinstance(item, dict) else item, f"{child}[{index}]")
        elif key == "url":
            add("URL", value.get("url_string") if isinstance(value, dict) else value, child)
        elif key == "domain":
            add("DOMAIN", value, child)
        elif key in CHILDREN:
            walk_indicators(records.object_value(value), child, add)


def alert_indicators(record, ref, add):
    helpers = business("records")
    ocsf, evidence, _triggering, raw, embedded, win = helpers.alert_fields(record)
    rule = helpers.first(record.get("rule_id"), raw.get("rule_id"), helpers.field(evidence, "data", "rule_id"))
    for endpoint, key, role in (("src_endpoint", "source_ip", "SRC_IP"), ("dst_endpoint", "destination_ip", "DEST_IP")):
        endpoint_data = helpers.object_value(helpers.first(evidence.get(endpoint), ocsf.get(endpoint)))
        raw_ip = raw.get("src_ip") if role == "SRC_IP" else helpers.first(raw.get("host"), win.get("destinationIp"))
        add("IP", helpers.first(record.get(key), endpoint_data.get("ip"), raw_ip), ref, role, rule)
    add("ASSET_ID", helpers.first(record.get("affected_asset_id"), helpers.field(ocsf, "device", "asset", "uid"), embedded.get("asset_id")),
        ref, "ASSET_ID", rule)
    add("IP", helpers.field(ocsf, "device", "ip"), f"{ref}.ocsf.device.ip")
    actor = helpers.object_value(evidence.get("actor"))
    process = helpers.object_value(actor.get("process")) or helpers.object_value(ocsf.get("process"))
    user = helpers.object_value(helpers.first(process.get("user"), actor.get("user")))
    add("USERNAME", helpers.first(user.get("name"), user.get("uid"), win.get("user"), helpers.field(embedded, "edr", "process_user")),
        ref, "USERNAME")
    dated = helpers.object_value(helpers.parsed(helpers.field(helpers.parsed(record.get("triggering_event")), "raw")))
    for data in (dated, embedded):
        windows = helpers.first(helpers.field(data, "data", "win"), data.get("win"))
        hashes = helpers.field(windows, "eventdata", "hashes")
        if not isinstance(hashes, str):
            continue
        for pair in hashes.split(","):
            match = re.fullmatch(r"\s*(?:MD5|SHA1|SHA256|SHA512)=(.*)", pair, re.IGNORECASE)
            if match:
                add("HASH", match[1], ref)


def indicators(incident, alerts):
    helpers = business("records")
    items = []
    for index, record in enumerate([incident, *alerts]):
        ref = f'alerts[{index - 1}]({helpers.first(record.get("alert_id"), record.get("id")) or ""})' if index else "incident"
        rule = helpers.first(record.get("rule_id"), record.get("ruleId")) if index else None

        def add(kind, value, path, role=None, scoped_rule=rule):
            if value is not None and value != "":
                items.append({"kind": kind, "value": normalize(kind, str(value)), "ref": path, "role": role, "rule": scoped_rule})

        for key, (kind, role) in DIRECT.items():
            add(kind, record.get(key), f"{ref}.{key}", role)
        ocsf = helpers.object_value(helpers.parsed(record.get("ocsf")))
        entities = helpers.first(record.get("entitiesJson"), record.get("entities_json"), record.get("entities"))
        for raw in (entities, record.get("observables"), ocsf.get("observables")):
            for item in helpers.rows(helpers.parsed(raw)):
                alias = str(helpers.first(item.get("type"), item.get("entityType"), item.get("iocType")) or "").upper()
                leaf = str(helpers.first(item.get("field"), item.get("name")) or "").rsplit(".", 1)[-1]
                kind = ALIASES.get(alias) or TYPES.get(item.get("type_id")) or OBSERVABLE.get(leaf)
                if kind:
                    add(kind, helpers.first(item.get("value"), item.get("iocValue"), item.get("ip"), item.get("assetId")), ref)
        if index:
            alert_indicators(record, ref, add)
        nodes = [(ocsf, f"{ref}.ocsf")]
        nodes.extend((item, f"{ref}.ocsf.evidences[{number}]") for number, item in enumerate(helpers.rows(helpers.parsed(ocsf.get("evidences")))))
        for node, path in nodes:
            for endpoint, role in (("src_endpoint", "SRC_IP"), ("dst_endpoint", "DEST_IP")):
                add("IP", helpers.field(node, endpoint, "ip"), f"{path}.{endpoint}.ip", role)
                add("DOMAIN", helpers.field(node, endpoint, "domain"), f"{path}.{endpoint}.domain")
            walk_indicators(node, path, add)
    return items


def matcher(kind, value):
    expected = "IP" if kind in ROLE_KINDS else kind
    if kind == "IP_CIDR":
        network = ipaddress.ip_network(str(value), strict=False)
        return expected, lambda candidate: ipaddress.ip_address(candidate) in network
    target = normalize(expected, value)
    return expected, lambda candidate: candidate == target


def classify(incident, alerts, whitelist, intel, queried_at):
    helpers = business("records")
    matches = []
    try:
        observed = indicators(incident, alerts)
        for base, entries in (("alert_whitelist", whitelist), ("intel", intel)):
            for row in entries:
                enabled = helpers.field(row, "enabled")
                if enabled is False or type(enabled) is int and enabled == 0:
                    continue
                if enabled is not True and (type(enabled) is not int or enabled != 1):
                    return None
                expiry = row.get("validUntil" if base == "intel" else "expiresAt")
                if expiry:
                    end = helpers.epoch(str(expiry), LOCAL_TIME)
                    if end is None:
                        return None
                    if end <= helpers.epoch(queried_at):
                        continue
                disposition = row.get("disposition")
                source = base if base == "alert_whitelist" else {"BLACKLIST": "intel_blacklist", "WHITELIST": "intel_whitelist"}.get(disposition)
                if source is None and disposition == "INDICATOR":
                    continue
                entry = row.get("whitelistId") or row.get("id")
                scope = row.get("scopeRuleIds") or []
                if source is None or entry is None or not isinstance(scope, list):
                    return None
                kind, raw = (row.get("iocType"), row.get("iocValue")) if base == "intel" else (row.get("type"), row.get("value"))
                expected, check = matcher(kind, raw)
                rules = {str(item) for item in scope}
                hits = {}
                for item in observed:
                    role = "SRC_IP" if kind == "IP_CIDR" else kind
                    if (item["kind"] != expected or (rules and str(item["rule"]) not in rules)
                            or (base == "alert_whitelist" and kind in ROLE_KINDS and role != item["role"]) or not check(item["value"])):
                        continue
                    hits.setdefault(item["value"], set()).add(item["ref"])
                for value, refs in hits.items():
                    matches.append({"source": source, "entry_id": str(entry), "entity_value": value, "evidence_refs": sorted(refs),
                                    "list_version": None, "queried_at": queried_at})
    except (TypeError, ValueError, OverflowError):
        return None
    sides = {row["source"] == "intel_blacklist" for row in matches}
    return {"verdict": "真实告警" if True in sides else "误报", "matches": matches} if len(sides) == 1 else None


async def complete_intel(page):
    records = business("records")
    rows, ids, expected = [], set(), None
    for number in range(1, 101):
        data = records.object_value(await page(number))
        total, batch = data.get("total"), data.get("rows")
        if type(total) is not int or not 0 <= total < 2**53 or expected not in (None, total) or not isinstance(batch, list):
            return None
        expected = total
        for row in batch:
            identity = records.field(row, "id")
            if identity is None or str(identity) in ids:
                return None
            ids.add(str(identity))
            rows.append(row)
        if len(rows) == total:
            return rows
        if not batch or len(rows) > total:
            return None
    return None
