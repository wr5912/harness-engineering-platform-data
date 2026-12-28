"""读取 SOC 的结构化回执并保留业务错误的原因与追踪号。"""

import json
import re


PRIVATE = re.compile(r"(?i)(authorization|bearer|token|password|api[_-]?key|secret)\s*[:=]?\s*[^\s,;]+")


def safe_detail(value):
    return PRIVATE.sub(r"\1=[已脱敏]", " ".join(str(value).split()))[:1200]


def unpack(value):
    if not isinstance(value, dict):
        raise ValueError("上游返回格式无效")
    content = value.get("contents", value.get("content"))
    nested = value.get("structuredContent")
    if nested is None and isinstance(content, list):
        try:
            nested = json.loads("\n".join(block["text"] for block in content if isinstance(block, dict) and isinstance(block.get("text"), str)))
        except ValueError as error:
            raise ValueError("上游回执无法解码为结构化数据") from error
    payload = unpack(nested) if nested is not None else value
    code = payload.get("code")
    if value.get("isError") is True or value.get("ok") is False or "code" in payload and str(code) not in ("0", "200"):
        details = [str(code) if code is not None else "", payload.get("msg") or payload.get("message") or payload.get("error") or "上游业务失败"]
        if payload.get("traceId"):
            details.append(f'traceId={payload["traceId"]}')
        raise ValueError(safe_detail(" ".join(map(str, filter(None, details)))))
    return payload
