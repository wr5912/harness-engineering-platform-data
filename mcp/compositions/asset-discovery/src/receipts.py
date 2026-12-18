"""读取 SOC 文本回执并生成可进入 Run 的核对事实。"""

import json
import math
import re
from hashlib import sha256


SAFE_INT_MAX = (1 << 53) - 1
ID_FIELD = re.compile(r"^(?:id|.*(?:Id|ID)|task_id|finding_id|preview_task_id)$")
PRIVATE_FIELD = re.compile(r"password|passwd|secret|token|api.?key|credential|community|authorization|cookie|previewHash", re.I)
POSITIVE_ID = re.compile(r"[1-9][0-9]*")


class _SourceInteger(str):
    """在 JSON 字段名可用前保留原整数的十进制文本。"""


class Refusal(RuntimeError):
    """SOC 正文明确拒绝受理。"""

    def __init__(self, code):
        self.code = code
        super().__init__(f"SOC 业务拒绝（{code}）")


class InvalidReply(RuntimeError):
    """未取得可作为事实的 SOC 回执。"""


def safe_integer(value):
    return (type(value) is int and abs(value) <= SAFE_INT_MAX
            or type(value) is float and value.is_integer() and abs(value) <= SAFE_INT_MAX)


def record_id(value):
    if isinstance(value, str) and POSITIVE_ID.fullmatch(value) and len(value) <= 19:
        return value
    if safe_integer(value) and value > 0:
        return str(int(value))
    return None


def task_id(value):
    if isinstance(value, str) and POSITIVE_ID.fullmatch(value):
        return value
    return record_id(value)


def identity(expected, record, *keys):
    supplied = [record[key] for key in keys if key in record]
    return bool(expected and supplied and all(task_id(value) == expected for value in supplied))


def _nonfinite(_literal):
    raise ValueError("SOC 数值无法无损读取")


def _exact_integers(value, key=""):
    if isinstance(value, dict):
        return {name: _exact_integers(item, name) for name, item in value.items()}
    if isinstance(value, list):
        return [_exact_integers(item) for item in value]
    if isinstance(value, _SourceInteger):
        if ID_FIELD.fullmatch(key) or len(value.lstrip("-")) > 16 or abs(int(value)) > SAFE_INT_MAX:
            return str(value)
        return int(value)
    if type(value) is float:
        if not math.isfinite(value) or value.is_integer() and (ID_FIELD.fullmatch(key) or not safe_integer(value)):
            raise ValueError("SOC 整数无法无损读取")
        if value.is_integer():
            return int(value)
    return value


def parse(text):
    return _exact_integers(json.loads(text, parse_int=_SourceInteger, parse_constant=_nonfinite))


def dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def digest(value):
    return sha256(dump(value).encode()).hexdigest()


def safe_facts(value):
    if isinstance(value, list):
        return [safe_facts(item) for item in value]
    if not isinstance(value, dict):
        if type(value) in (int, float) and (not math.isfinite(value) or value % 1 == 0 and not safe_integer(value)):
            raise ValueError("SOC 回执已丢失整数精度")
        return value
    facts = {}
    for key, item in value.items():
        if PRIVATE_FIELD.search(key):
            continue
        exact_id = record_id(item) if ID_FIELD.fullmatch(key) else None
        if exact_id:
            facts[key] = exact_id
        elif key.endswith("Json") and isinstance(item, str):
            try:
                facts[key] = dump(safe_facts(parse(item)))
            except ValueError:
                continue
        else:
            facts[key] = safe_facts(item)
    return facts


def _body(reply):
    blocks = reply.get("contents")
    if blocks is None:
        blocks = reply.get("content")
    if not isinstance(blocks, list):
        return reply.get("structuredContent", reply)
    if len(blocks) != 1 or not isinstance(blocks[0], dict) or not isinstance(blocks[0].get("text"), str):
        raise InvalidReply("SOC 回执缺少唯一 JSON 正文")
    try:
        return parse(blocks[0]["text"])
    except ValueError:
        raise InvalidReply("SOC JSON 无法无损解析") from None


def unwrap(reply):
    if not isinstance(reply, dict) or reply.get("isError") or reply.get("ok") is False:
        raise InvalidReply("MCP 回执为错误；业务受理未确认")
    value = _body(reply)
    if not isinstance(value, dict) or "code" not in value:
        raise InvalidReply("SOC 回执缺少业务状态")
    code = value["code"]
    if type(code) is bool or code not in (0, 200, "0", "200"):
        if not re.fullmatch(r"[0-9]{1,6}", str(code)):
            raise InvalidReply("SOC 回执业务码无效")
        raise Refusal(str(code))
    data = value.get("data")
    if not isinstance(data, dict) or not data:
        raise InvalidReply("SOC 回执缺少对象事实")
    return data
