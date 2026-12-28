"""设备策略草稿的模板校验、差异装配和运行回执。"""

from copy import deepcopy
import json

from hep_lfx import business, current_run, describe_operation, invoke, resource


def schema():
    return json.loads(resource("policy_schema"))


def object_of(value, label):
    if not isinstance(value, dict):
        raise ValueError(f"{label}必须是对象")
    return value


def exact_keys(value, keys, label):
    for key in keys:
        if key not in value:
            raise ValueError(f"{label}缺少{key}")
    unexpected = next((key for key in value if key not in keys), None)
    if unexpected is not None:
        raise ValueError(f"{label}不支持字段{unexpected}")


def identity(value, label):
    if not isinstance(value, str) or not value:
        raise ValueError(f"{label}必须是非空string")


def validate_field(item, rule, label):
    if rule is None:
        raise ValueError(f"{label}不支持该字段")
    if not isinstance(item, str):
        raise ValueError(f"{label}必须是string，不自动转换")
    values = rule.get("values")
    if values is not None and item not in values:
        raise ValueError(f"{label}不在已确认取值中")


def validate_maps(value, label, *, complete=False):
    for name, definition in schema()["maps"].items():
        fields = object_of(value[name], f"{label}.{name}")
        rules = definition["fields"]
        if complete:
            exact_keys(fields, rules, f"{label}.{name}")
        for field, item in fields.items():
            validate_field(item, rules.get(field), f"{label}.{name}.{field}")


def input_of(value):
    exact_keys(object_of(value, "input"), ("hostip", "delta", "stop"), "input")
    identity(value["hostip"], "hostip")
    if value["stop"] not in ("preview", "apply"):
        raise ValueError("stop仅支持preview/apply")
    delta = object_of(value["delta"], "delta")
    names = schema()["maps"]
    unexpected = next((name for name in delta if name not in names), None)
    if unexpected is not None:
        raise ValueError(f"delta不支持字段{unexpected}")
    normalized = {name: delta.get(name, {}) for name in names}
    validate_maps(normalized, "delta")
    if value["stop"] == "apply" and not any(normalized.values()):
        raise ValueError("delta至少提供一个字段")
    return {"hostip": value["hostip"], "delta": deepcopy(normalized), "stop": value["stop"]}


def validate_body(body, *, complete=False):
    definition = schema()
    exact_keys(object_of(body, "body"), [*definition["identityFields"], *definition["maps"]], "body")
    for key in definition["identityFields"]:
        identity(body[key], f"body.{key}")
    validate_maps(body, "body.maps", complete=complete)


def prepare(value, _config, _context):
    input_of(value)
    return {"upstreamCalls": [], "writeAttempted": False}


def run_state():
    state = current_run.get()["shared"]
    if not isinstance(state.get("upstreamCalls"), list) or type(state.get("writeAttempted")) is not bool:
        raise ValueError("缺少本次运行的真实上游状态")
    return state


def source_operation(key):
    contract = json.loads(resource("tool_contract"))
    operation = contract["operations"].get(key)
    if not isinstance(operation, str) or not operation.strip():
        raise ValueError(f"真实XX工具未配置：operations.{key}")
    alias = contract["connectionAlias"]
    connection = current_run.get()["config"].get("connections", {}).get(alias)
    if not isinstance(connection, str) or not connection.strip():
        raise ValueError(f"真实XX连接未配置：connections.{alias}")
    return connection, operation


async def call_source(key, parameters, *, read=False):
    connection, operation = source_operation(key)
    if read:
        # 使用受理时的连接指纹核对只读合同，防止 preview 经错误登记进入写操作。
        await describe_operation(connection, operation)
    state = run_state()
    if not read:
        if state["writeAttempted"]:
            raise ValueError("本次运行已尝试真实模板写入，不重复调用")
        state["writeAttempted"] = True
    state["upstreamCalls"].append({"operationKey": key, "operation": operation,
                                   "parameters": deepcopy(parameters)})
    return await invoke(connection, operation, parameters)


async def read_template(value):
    request = input_of(value)
    reply = await call_source("readPolicyTemplate", {"hostip": request["hostip"]}, read=True)
    envelope = business("soc_receipt").unpack(reply)
    template = envelope.get("data", envelope)
    validate_body(template, complete=True)
    return {**request, "source": "real-upstream", "template": deepcopy(template)}


async def assemble(value):
    request = input_of({key: value[key] for key in ("hostip", "delta", "stop")})
    template = value["template"]
    validate_body(template, complete=True)
    if template["hostip"] != request["hostip"]:
        raise ValueError("真实模板hostip与本次输入不一致")
    body = {"hostid": template["hostid"], "hostip": template["hostip"], **request["delta"]}
    differences = []
    for name in schema()["maps"]:
        for field, after in body[name].items():
            before = template[name][field]
            if before != after:
                differences.append({"map": name, "field": field, "before": before, "after": after})
    if request["stop"] == "apply" and not differences:
        raise ValueError("apply至少需要一项实际差异，不执行无修改的真实写入")
    return {**value, **request, "body": body, "differences": differences}


async def apply(value):
    if value["stop"] != "apply":
        raise ValueError("preview停点禁止调用真实模板写入工具")
    body = value["body"]
    validate_body(body)
    if body["hostid"] != value["template"]["hostid"] or body["hostip"] != value["hostip"]:
        raise ValueError("真实写入目标与已读取模板不一致")
    receipt = await call_source("writePolicyTemplate", body)
    return {**value, "receipt": receipt}


async def result(value):
    state = run_state()
    written = "receipt" in value
    writes = sum(call["operationKey"] == "writePolicyTemplate" for call in state["upstreamCalls"])
    if written and (value["stop"] != "apply" or not state["writeAttempted"] or writes != 1):
        raise ValueError("缺少本次运行的一次真实模板写入调用")
    if not written and (state["writeAttempted"] or value["stop"] != "preview"):
        raise ValueError("当前分支缺少可核对的模板写入回执")
    body = value["body"]
    message = ("真实模板写入工具已返回；设备效果尚未独立核对。" if written
               else "真实模板已读取并生成本地参数/差异草案；未调用真实写入工具。")
    return {
        "source": "real-upstream", "success": True, "stage": "submitted" if written else "preview",
        "stop": value["stop"], "previewType": "local-parameters-and-diff", "upstreamPreview": False,
        "realWriteAttempted": written, "target": {"hostid": body["hostid"], "hostip": body["hostip"]},
        "template": deepcopy(value["template"]), "body": deepcopy(body), "differences": deepcopy(value["differences"]),
        "receipt": deepcopy(value.get("receipt")), "upstreamCalls": deepcopy(state["upstreamCalls"]), "message": message,
    }
