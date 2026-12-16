"""同一冻结告警快照的组与成员读取。"""

from hep_lfx import business


def stable_total(page, previous):
    evidence = business("evidence")
    totals = [page[key] for key in ("total", "totalAlerts", "totalMembers") if key in page]
    if any(not evidence.integer(value) for value in totals) or len(set(totals)) > 1:
        raise evidence.ReadFailure("告警分页总数字段无效或冲突")
    if totals and previous is not None and totals[0] != previous:
        raise evidence.ReadFailure("告警组内成员总数在分页中变化")
    return totals[0] if totals else previous


class Paging:
    def __init__(self):
        self.cursor = None
        self.seen = set()

    def fields(self):
        return {"cursor": self.cursor} if self.cursor else {}

    def advance(self, page, count, length, total, allow_empty=False):
        failure = business("evidence").ReadFailure
        if total is not None and count > total:
            raise failure("告警分页数量超过固定总数")
        if not length and not (allow_empty and count == total == 0):
            raise failure("告警分页零页或没有进展")
        if "nextCursor" not in page:
            if self.seen or total is None:
                raise failure("告警页未提供显式游标终点或稳定总数")
            return count < total
        cursor = page["nextCursor"]
        if cursor is None or cursor == "":
            if total is not None and count != total:
                raise failure("告警数量与显式游标终点矛盾")
            return False
        if not isinstance(cursor, str) or not cursor.strip() or cursor in self.seen or not length:
            raise failure("告警游标重复、无效或无进展")
        if total is not None and count >= total:
            raise failure("告警固定总数已达上限，未继续续页")
        self.cursor = cursor
        self.seen.add(cursor)
        return True


def member_ids(items, seen):
    evidence = business("evidence")
    for item in items:
        if not isinstance(item, dict):
            raise evidence.ReadFailure("告警成员不是对象，无法核实稳定身份")
        fields = [name for name in ("alertId", "id", "eventId", "uuid", "_id") if name in item]
        if not fields or any(not (isinstance(item[name], str) and item[name].strip() or evidence.integer(item[name])) for name in fields):
            raise evidence.ReadFailure("告警成员缺少可核实稳定 ID")
        identities = {f"{name}:{item[name]}" for name in fields} | {f"stable:{item[fields[0]]}"}
        if identities & seen:
            raise evidence.ReadFailure("告警成员稳定 ID 跨页或跨组重复，未去重后声称完整")
        seen.update(identities)


async def read_groups(context, base, result, receipts):
    evidence = business("evidence")
    groups, pages = result["groups"], result["raw_pages"]["groups"]
    paging, seen, page_num = Paging(), set(), 1
    while True:
        snapshot = {"snapshotId": result["snapshotId"]} if "snapshotId" in result else {}
        request = {**base, "pageNum": page_num, **snapshot, **paging.fields()}
        page = evidence.payload(await context.read("detect", "list_detect_alert", {"req": request}, receipts))
        pages.append({"request": request, "response": evidence.redact(page)})
        if not isinstance(page, dict) or not isinstance(page.get("groups"), list) or page.get("truncated") is not False:
            raise evidence.ReadFailure("告警分组快照结构未知或截断")
        if not isinstance(page.get("snapshotId"), str) or not page["snapshotId"].strip():
            raise evidence.ReadFailure("告警分组缺少固定快照身份")
        for key in ("snapshotId", "totalGroups", "totalAlerts"):
            value = page.get(key)
            if key != "snapshotId" and not evidence.integer(value) or key in result and result[key] != value:
                raise evidence.ReadFailure("告警快照或总数在分页中变化")
            result[key] = value
        stable_total(page, result["totalAlerts"])
        groups.extend(page["groups"])
        for item in page["groups"]:
            group = item.get("groupKey") if isinstance(item, dict) else None
            if not isinstance(group, str) or not group.strip() or group in seen:
                raise evidence.ReadFailure("告警分组身份缺失或重复")
            seen.add(group)
        if not paging.advance(page, len(groups), len(page["groups"]), result["totalGroups"], allow_empty=True):
            return
        page_num += 1


async def read_members(context, base, group_key, result, receipts, seen):
    evidence = business("evidence")
    members, pages = result["members"], result["raw_pages"]["members"]
    snapshot = result["snapshotId"]
    paging, count, total, page_num = Paging(), 0, None, 1
    while True:
        request = {**base, "pageNum": page_num, "snapshotId": snapshot, "groupKey": group_key, **paging.fields()}
        page = evidence.payload(await context.read("detect", "get_detect_alert_group_members", {"req": request}, receipts))
        pages.append({"request": request, "response": evidence.redact(page)})
        if not isinstance(page, dict) or page.get("truncated") is True or page.get("groupKey", group_key) != group_key or page.get("snapshotId", snapshot) != snapshot:
            raise evidence.ReadFailure("告警成员页截断、结构不明或身份与原请求不符")
        arrays = [page[key] for key in ("members", "alerts", "items", "records", "rows") if isinstance(page.get(key), list)]
        if len(arrays) != 1:
            raise evidence.ReadFailure("告警成员页无唯一数组")
        [page_items] = arrays
        members.extend(page_items)
        count += len(page_items)
        if len(members) > result["totalAlerts"]:
            raise evidence.ReadFailure("告警成员累计超过固定快照总数，未继续续页")
        member_ids(page_items, seen)
        total = stable_total(page, total)
        if not paging.advance(page, count, len(page_items), total):
            return
        page_num += 1


async def alerts(context, asset, window, receipts):
    evidence = business("evidence")
    base = {"assetId": str(asset["assetId"]), **window, "pageSize": 100}
    result = {"assetId": base["assetId"], **window, "groups": [], "members": [], "raw_pages": {"groups": [], "members": []}, "complete": False}
    try:
        await read_groups(context, base, result, receipts)
        seen = set()
        for group in result["groups"]:
            await read_members(context, base, group["groupKey"], result, receipts, seen)
        if len(result["members"]) != result["totalAlerts"]:
            raise evidence.ReadFailure("告警成员与固定快照总数不一致")
        result.update(complete=True, gaps=["固定窗口的告警记录不能单独排除故障。"])
        return "observed", result
    except evidence.ReadFailure as error:
        result.update(error=str(error), gaps=["告警记录不完整，已保留已取得的页和原错误。"])
        return "unknown", result
