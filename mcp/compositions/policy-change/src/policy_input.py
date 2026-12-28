"""将已核对的请求和设备合同解析为预览输入。"""

import asyncio
from ipaddress import IPv4Address
import json
import re
import unicodedata

from hep_lfx import business, progress


ACL_FIELDS = {
    "enabled": "enabled", "action": "action", "binding_scope": "bindingScope",
    "direction": "direction", "position_mode": "positionMode", "rule_name": "ruleName",
}
ADDRESS_KEYS = ("sourceIp", "destinationIp")
ADDRESS_LIST_KEYS = ("sourceAddresses", "destinationAddresses")


class FieldError(ValueError):
    def __init__(self, field, kind, message):
        super().__init__(message)
        self.field = field
        self.kind = kind


def field_error(key, kind, business_key=None):
    messages = {"required": "缺少策略参数", "enum": "策略参数不在当前枚举中", "format": "策略参数不符合当前格式"}
    suffix = f"（changes.{business_key}）" if business_key and kind == "required" else ""
    return FieldError(key, kind, f"{messages[kind]}：{key}{suffix}")


def address(value, key, allow_prefix):
    description = "IPv4 地址或 IPv4 CIDR（前缀 /0–32）" if allow_prefix else "单个 IPv4 地址"
    if not isinstance(value, str):
        raise ValueError(f"{key} 须为{description}")
    host, slash, prefix = value.partition("/")
    try:
        IPv4Address(host)
        if slash and (not allow_prefix or not re.fullmatch(r"(?:[0-9]|[12][0-9]|3[0-2])", prefix)):
            raise ValueError("无效掩码")
    except ValueError as error:
        raise ValueError(f"{key} 须为{description}") from error
    return {"kind": "cidr" if slash else "ip", "value": value}


def acl_addresses(value, legacy):
    lists = not legacy and any(key in value for key in ADDRESS_LIST_KEYS)
    if lists and (any(key in value for key in ADDRESS_KEYS) or not all(isinstance(value.get(key), list) and value[key] for key in ADDRESS_LIST_KEYS)):
        raise ValueError("changes 必须完整配对 sourceAddresses 和 destinationAddresses，不能混传旧地址字段")
    if not lists and not all(key in value for key in ADDRESS_KEYS):
        raise ValueError("changes 需要已选设备及两个有效的单个 IPv4 地址")
    keys = ADDRESS_LIST_KEYS if lists else ADDRESS_KEYS
    groups = [value[key] if lists else [value[key]] for key in keys]
    return [[address(item, f"changes.{key}[{index}]" if lists else f"changes.{key}", lists) for index, item in enumerate(items)]
            for key, items in zip(keys, groups)]


def acl_payload(value, addresses):
    source, destination = addresses
    attributes = {key: value[alias] for key, alias in ACL_FIELDS.items() if alias in value}
    return {**attributes, "address_family": "ipv4", "match": {
        "source_addresses": source, "destination_addresses": destination,
        "source_negated": False, "destination_negated": False,
        "services": [{"kind": "inline", "protocol": value["protocol"],
                      "source_ports": [{"kind": "any"}],
                      "destination_ports": [{"kind": "port", "value": value["destinationPort"]}]}],
    }}


def verified_rows(receipt, label):
    soc = business("policy_soc")
    items, data = soc.rows(receipt), soc.data(receipt)
    bodies = [body for body in (receipt, data) if isinstance(body, dict)]
    if any(body.get("success") is False or body.get("total") is not None and
           (type(body["total"]) is not int or body["total"] != len(items)) for body in bodies):
        raise ValueError(f"无法核实完整的{label}")
    return items


def matches_value(actual, allowed):
    return any(type(actual) is type(value) and actual == value for value in allowed)


def read_enum(field):
    encoded = field.get("enumValuesJson")
    if encoded in (None, ""):
        return None
    try:
        choices = json.loads(encoded)
    except (ValueError, TypeError) as error:
        raise ValueError(f"无法核实实时 ACL 字段枚举：{field.get('fieldName')}") from error
    if not isinstance(choices, list):
        raise ValueError(f"无法核实实时 ACL 字段枚举：{field.get('fieldName')}")
    return choices


def read_pattern(field):
    pattern = field.get("validationPattern")
    if pattern in (None, ""):
        return None
    try:
        return re.compile(pattern)
    except (re.error, TypeError) as error:
        raise ValueError(f"无法核实实时 ACL 字段格式：{field.get('fieldName')}") from error


def validate_field(field, payload, strict):
    key = field["fieldName"]
    value = payload.get(key)
    if field.get("required") and (key not in payload or not strict and value in (None, "")):
        if strict and key not in ACL_FIELDS:
            raise FieldError(key, "required", f"缺少策略参数：{key}（当前业务对象不能提供）")
        raise field_error(key, "required", ACL_FIELDS.get(key) if strict else None)
    if not strict and value is None:
        return
    choices = read_enum(field)
    pattern = read_pattern(field)
    if strict and key in ("direction", "position_mode") and key in payload and choices is None and pattern is None:
        raise ValueError(f"无法核实实时 ACL 字段允许值：{key}")
    if key in payload and choices is not None and not matches_value(value, choices):
        raise field_error(key, "enum")
    if key in payload and pattern and (not isinstance(value, str) or not pattern.fullmatch(value)):
        raise field_error(key, "format")


def validate_fields(fields, payload, simple, legacy):
    names = []
    for field in fields:
        if not isinstance(field, dict) or not isinstance(field.get("fieldName"), str) or not field["fieldName"].strip():
            raise ValueError("无法核实实时 ACL 字段合同")
        if simple and not legacy and (field["fieldName"] in names or type(field.get("required")) is not bool):
            raise ValueError("无法核实实时 ACL 字段合同")
        names.append(field["fieldName"])
        validate_field(field, payload, simple and not legacy)
    if legacy and any(names.count(key) != 1 for key in payload):
        raise ValueError("所选设备的实时 ACL 字段合同与 aclAdd 不匹配，不进行预览")
    if simple and not legacy:
        unsupported = next((key for key in payload if key not in names), None)
        if unsupported:
            raise ValueError(f"实时 ACL 字段合同不支持策略参数：{unsupported}")


def safe_text(value, limit):
    return isinstance(value, str) and 0 < len(value) <= limit and all(
        not unicodedata.category(char).startswith("C") and char not in "\u2028\u2029" for char in value)


def safe_enum(value):
    return type(value) is bool or type(value) is int and abs(value) <= 2**53 - 1 or safe_text(value, 128)


def package_issue(error, scope, field, input_path):
    if not safe_text(error.field, 128) or not safe_text(scope["policyConfigKey"], 128):
        return None
    issue = {"schemaVersion": 1, **scope, "kind": error.kind, "field": error.field}
    if input_path:
        issue["inputPath"] = input_path
    pattern, choices = read_pattern(field), read_enum(field)
    if pattern:
        if not safe_text(pattern.pattern, 256):
            return None
        issue["pattern"] = pattern.pattern
    if choices is None:
        return issue
    if not choices or len(choices) > 32 or not all(safe_enum(value) for value in choices):
        return None
    allowed = []
    for value in choices:
        if (not pattern or isinstance(value, str) and pattern.fullmatch(value)) and not matches_value(value, allowed):
            allowed.append(value)
    return {**issue, "allowedValues": allowed} if allowed else None


async def report_issue(error, node_id, lookup, choice, position, mode, configs, receipt, requested_key):
    key = choice["value"]
    if choice.get("inputMode") != "PARAMETERS" or mode == "changes-array" and requested_key != key:
        return
    try:
        verified_rows(configs, "策略配置目录")
        fields = [field for field in verified_rows(receipt, "实时策略字段合同")
                  if isinstance(field, dict) and field.get("fieldName") == error.field]
        if len(fields) != 1 or type(fields[0].get("required")) is not bool:
            return
        path = ["changes", position, "payload", error.field] if mode == "changes-array" else None
        business_key = ACL_FIELDS.get(error.field)
        if business_key and (mode == "changes" or mode == "aclAdd" and business_key != "ruleName"):
            path = [mode, business_key]
        issue = package_issue(error, {**lookup, "policyConfigKey": key, "itemIndex": position}, fields[0], path)
    except ValueError:
        return
    if issue:
        await progress(node_id, status="running", parameterIssue=issue)


async def resolve_change(change, position, mode, payload, devices, node_id, *, preview):
    soc = business("policy_soc")
    simple = mode != "changes-array"
    device = [item for item in devices[change["configKind"]] if item.get("deviceId") == change["deviceId"]]
    if len(device) != 1:
        raise ValueError(f"执行设备不唯一或不支持下发：{change['deviceId']}")
    if change["operation"] in ("MODIFY", "DELETE") and not change.get("targetExternalId"):
        raise ValueError("修改或删除必须指定原配置 targetExternalId")
    lookup = {name: change[name] for name in ("deviceId", "configKind", "operation")}
    requested_key = change.get("policyConfigKey")
    configs = await soc.request("ingest", "get_admin_dispatch_task_policy_configs", lookup, read=True)
    candidates = verified_rows(configs, "策略配置目录") if mode == "changes" else soc.rows(configs)
    if mode == "changes" and any(not isinstance(item.get("value"), str) or not item["value"].strip() for item in candidates):
        raise ValueError("无法核实当前策略配置键")
    choices = [item for item in candidates if not requested_key or item.get("value") == requested_key]
    if len(choices) != 1:
        raise ValueError("策略配置不唯一或已失效，请从当前目录选择 policyConfigKey")
    choice = choices[0]
    selected_key, input_mode = choice["value"], choice.get("inputMode")
    if input_mode and input_mode != "PARAMETERS":
        raise ValueError("当前配置不支持参数方式，请先核对真实配置合同")
    if mode == "aclAdd" and (selected_key != "ACL" or input_mode != "PARAMETERS"):
        raise ValueError("所选配置不支持 aclAdd 简化输入")
    if mode == "changes" and input_mode != "PARAMETERS":
        raise ValueError("无法核实当前 ACL 配置支持参数方式")
    fetch_key = selected_key if simple else requested_key
    receipt = await soc.request("ingest", "get_admin_dispatch_task_input_fields",
                                {**lookup, **({"policyConfigKey": fetch_key} if fetch_key else {})}, read=True)
    fields = verified_rows(receipt, "实时 ACL 字段合同") if mode == "changes" else soc.rows(receipt)
    body = payload if simple else change["payload"]
    try:
        validate_fields(fields, body, simple, mode == "aclAdd")
    except FieldError as error:
        if preview:
            await report_issue(error, node_id, lookup, choice, position, mode, configs, receipt, requested_key)
        raise
    result = {**change, "payload": body, "policyConfigKey": selected_key}
    return {**result, **{key: device[0][key] for key in ("vendor", "deviceType") if key in device[0]}}


async def load_devices(requested, simple):
    soc = business("policy_soc")
    kinds = list(dict.fromkeys(change["configKind"] for change in requested))

    async def load(kind):
        args = {"configKind": kind, **({"operation": "ADD"} if simple else {})}
        return soc.rows(await soc.request("ingest", "get_ingest_dispatch_dispatchable_devices", args, read=True))

    return dict(zip(kinds, await asyncio.gather(*(load(kind) for kind in kinds))))


async def resolve(value, node_id):
    if "taskId" in value:
        return value
    legacy = "aclAdd" in value
    source = value["aclAdd"] if legacy else value["changes"]
    simple = legacy or isinstance(source, dict)
    mode = "aclAdd" if legacy else "changes" if simple else "changes-array"
    if simple:
        if not isinstance(source.get("deviceId"), str) or not source["deviceId"].strip():
            raise ValueError("需要已选设备")
        payload = acl_payload(source, acl_addresses(source, legacy))
        requested = [{"deviceId": source["deviceId"], "configKind": "ACL", "operation": "ADD",
                      **({"policyConfigKey": source["policyConfigKey"]} if "policyConfigKey" in source else {})}]
    else:
        requested, payload = source, None
    devices = await load_devices(requested, simple)
    changes = await asyncio.gather(*(resolve_change(change, index, mode, payload, devices, node_id, preview=value["stop"] == "preview")
                                      for index, change in enumerate(requested)))
    return {**value, "changes": changes}
