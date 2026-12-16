"""解码实时动作目录与关联原请求回执。"""

from hep_lfx import McpInvocationError, business, current_run, invoke


def safe_detail(value):
    return business("soc_receipt").safe_detail(value)


def data(value):
    return value.get("data", value)


async def request(alias, operation, arguments, *, read=False):
    connection = current_run.get()["config"].get("connections", {}).get(alias)
    if not connection:
        raise ValueError(f"缺少连接：{alias}")
    for attempt in range(3):
        try:
            return business("soc_receipt").unpack(await invoke(connection, operation, arguments))
        except McpInvocationError as error:
            retryable = error.transport_code in ("ECONNRESET", "ETIMEDOUT") or error.status in (429, 502, 503, 504)
            if not read or attempt == 2 or not retryable:
                raise


async def rows(alias, operation, arguments):
    payload = await request(alias, operation, arguments, read=True)
    source = payload.get("rows", data(payload))
    if isinstance(source, dict):
        source = next((source[key] for key in ("records", "rows", "list") if key in source), None)
    if not isinstance(source, list) or any(not isinstance(item, dict) for item in source):
        raise ValueError("上游缺少可核对的记录列表")
    return source
