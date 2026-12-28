"""核对已冻结的设备指令模板和目标身份。"""

import json

from hep_lfx import current_run, resource


def commands():
    return json.loads(resource("commands"))


def contract():
    return json.loads(resource("tool_contract"))


def required_text(value, fields):
    return (isinstance(value, dict) and all(isinstance(value.get(key), str) and value[key].strip()
                                          for key in fields))


def prepare(value, _config, _context):
    if (not required_text(value, ("hostIp", "commandid", "stop")) or len(value) != 3
            or value["stop"] not in ("preview", "apply")):
        raise ValueError("仅接受hostIp、commandid、stop三个非空string字段；stop仅preview/apply")
    return {"input": value, "upstreamCalls": [], "submissionAttempted": False}


def verify_operation(name):
    contract_value = contract()
    operation = contract_value["operations"].get(name)
    if not isinstance(operation, str) or not operation.strip():
        raise ValueError(f"真实XX工具未配置：operations.{name}")
    alias = contract_value["connectionAlias"]
    if not current_run.get()["config"].get("connections", {}).get(alias):
        raise ValueError(f"真实XX连接未配置：connections.{alias}")
    raise ValueError("当前版本未登记经核对的设备指令服务")


async def lookup_host(_value):
    verify_operation("lookupHost")


async def assemble_command(value):
    host = value.get("host")
    source = current_run.get()["shared"]
    operations = source["upstreamCalls"]
    if len(operations) != 1 or operations[0].get("operationKey") != "lookupHost":
        raise ValueError("缺少本次运行唯一的真实查主机记录")
    if not required_text(host, ("hostid", "hostip")) or host["hostip"] != value["hostIp"]:
        raise ValueError("真实查主机返回的hostip与请求不一致")
    command = commands().get(value["commandid"])
    if not command:
        raise ValueError("commandid不属于已确认的十一项指令映射")
    return {"stop": value["stop"], "commandName": command,
            "request": {"hostid": host["hostid"], "hostip": host["hostip"], "commandid": value["commandid"]}}


async def preview_result(value):
    state = current_run.get()["shared"]
    if value["stop"] != "preview" or state["submissionAttempted"]:
        raise ValueError("preview分支不得调用真实写入工具")
    return {**value, "source": "real-upstream", "stage": "preview", "submitted": False,
            "previewKind": "local-request-draft", "deviceEffectVerified": False,
            "message": "已读取真实主机并生成本地请求草案；未调用真实指令写入工具。",
            "upstreamCalls": state["upstreamCalls"]}


async def submit_command(_value):
    verify_operation("sendCommand")


async def apply_result(_value):
    raise ValueError("缺少本次运行的一次真实指令写入调用")
