"""通过冻结连接读取策略证据，受控写入只派发一次。"""

from hashlib import sha256
import json

from hep_lfx import business, current_run, invoke


def object_of(value):
    return value if isinstance(value, dict) else {}


def data(value):
    return value.get("data", value) if isinstance(value, dict) else value


def rows(value):
    body = data(value)
    if isinstance(body, list):
        return body
    for key in ("records", "rows", "items", "list"):
        item = object_of(body).get(key)
        if isinstance(item, list):
            return item
    return []


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def digest(value):
    return sha256(canonical(value).encode()).hexdigest()


def for_run():
    return current_run.get()["config"]


async def send(alias, operation, arguments):
    run = current_run.get()
    connection = run["config"].get("connections", {}).get(alias)
    if not isinstance(connection, str) or not connection:
        raise ValueError(f"缺少连接：{alias}")
    dispatched = run.setdefault("business_state", {}).setdefault("policy_effects", set())
    key = (connection, operation, digest(arguments))
    if key in dispatched:
        raise RuntimeError("本 Run 已派发该写操作，请只读核对原任务")
    dispatched.add(key)
    return await invoke(connection, operation, arguments)


async def request(alias, operation, arguments, *, read=False):
    receipt = business("soc_receipt")
    if not read:
        return receipt.unpack(await send(alias, operation, arguments))
    connection = for_run().get("connections", {}).get(alias)
    if not isinstance(connection, str) or not connection:
        raise ValueError(f"缺少连接：{alias}")
    for attempt in range(2):
        try:
            return receipt.unpack(await invoke(connection, operation, arguments))
        except RuntimeError as error:
            code = getattr(error, "transport_code", None) or getattr(error, "code", None)
            if attempt or code not in ("ECONNRESET", "ETIMEDOUT", "EPIPE"):
                raise
