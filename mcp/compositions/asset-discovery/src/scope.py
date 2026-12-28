"""标准化已提交给 SOC 的 IPv4 纳入与排除范围。"""

import re
from ipaddress import IPv4Address, IPv4Network


MAX_HOSTS = 4096
RANGE_SEPARATOR = re.compile(r"(?<=[0-9])\s*(?:-|到|至)\s*(?=[0-9])")
TERMS = re.compile(r"[\s,，;；]+")
CIDR = re.compile(r"([^/]+)/(0|[1-9][0-9]?)")


def ip_value(value):
    if not isinstance(value, str):
        return None
    try:
        return int(IPv4Address(value))
    except ValueError:
        return None


def _network_bounds(term):
    cidr = CIDR.fullmatch(term)
    if not cidr or ip_value(cidr[1]) is None or int(cidr[2]) > 32:
        raise ValueError("IPv4 CIDR 无效")
    try:
        network = IPv4Network(term)
    except ValueError:
        raise ValueError("CIDR 未按网络地址对齐") from None
    return int(network.network_address), int(network.broadcast_address)


def _bounds(term):
    single = ip_value(term)
    if single is not None:
        return single, single
    if "/" in term:
        return _network_bounds(term)
    endpoints = [ip_value(part) for part in term.split("-")]
    if len(endpoints) != 2 or None in endpoints:
        raise ValueError("起止范围缺少合法 IPv4 端点")
    low, high = endpoints
    if high < low:
        raise ValueError("起止范围逆序")
    return low, high


def _count(intervals):
    return sum(high - low + 1 for low, high in intervals)


def normalize(raw, allow_empty=False):
    if not isinstance(raw, str) or len(raw) > 4096 or (not allow_empty and not raw.strip()):
        raise ValueError("请提供明确的 IPv4、CIDR 或起止范围")
    if not raw.strip():
        return "", []
    terms = list(dict.fromkeys(TERMS.split(RANGE_SEPARATOR.sub("-", raw.strip()))))
    count = 0
    intervals = []
    for term in terms:
        low, high = _bounds(term)
        count += high - low + 1
        if count > MAX_HOSTS:
            raise ValueError("单次范围最多 4096 个地址")
        intervals.append((low, high))
    merged = []
    for low, high in sorted(intervals):
        if merged and low <= merged[-1][1] + 1:
            merged[-1][1] = max(merged[-1][1], high)
        else:
            merged.append([low, high])
    return ",".join(terms), merged


def requested(value):
    ranges, included = normalize(value.get("ranges"))
    excluded_ranges, excluded = normalize(value.get("excluded_ranges", ""), allow_empty=True)
    for low, high in excluded:
        if not any(first <= low <= high <= last for first, last in included):
            raise ValueError("排除范围不完全属于纳入范围")
    count = _count(included) - _count(excluded)
    if not count:
        raise ValueError("应用排除后没有目标地址")
    return {"ranges": ranges, "excluded_ranges": excluded_ranges, "targetCount": count,
            "branch": "single" if ip_value(ranges) is not None else "range", "included": included, "excluded": excluded}


def matches(reply, expected):
    supplied = [reply[key] for key in ("includedRanges", "ranges") if key in reply]
    if reply.get("autoAdopt") is not False or not supplied:
        return False
    excluded = reply.get("excludedRanges")
    try:
        return (all(normalize(ranges)[0] == expected["ranges"] for ranges in supplied)
                and normalize("" if excluded is None else excluded, allow_empty=True)[0] == expected["excluded_ranges"])
    except ValueError:
        return False


def contains(address, intervals):
    value = ip_value(address)
    return value is not None and any(low <= value <= high for low, high in intervals)
