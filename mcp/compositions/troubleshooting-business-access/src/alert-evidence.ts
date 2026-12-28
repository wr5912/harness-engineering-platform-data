import { isZonedObservationTime } from './business-evidence.ts'

type Value = Record<string, any>
type AlertScope = { assetId: string; from: string; to: string }
type ReadPage = (operation: 'list_detect_alert' | 'get_detect_alert_group_members', request: Value) => Promise<unknown>
type MemberRecord = { groupKey: string; items: Value[]; complete: boolean }

export type AlertEvidence = {
  groups: Value[]
  members: MemberRecord[]
  snapshotId?: string
  expected?: number
  expectedAlerts?: number
  asOf?: string
}

const object = (value: unknown): value is Value => value !== null && typeof value === 'object' && !Array.isArray(value)

function readGroupPage(raw: unknown, evidence: AlertEvidence) {
  if (!object(raw) || !Array.isArray(raw.groups) || !Number.isSafeInteger(raw.totalGroups)
    || raw.totalGroups < 0 || raw.truncated !== false || typeof raw.snapshotId !== 'string' || !isZonedObservationTime(raw.asOf)) {
    throw new Error('告警缺少完整分页、快照或明确时间合同')
  }
  if (evidence.snapshotId && evidence.snapshotId !== raw.snapshotId
    || evidence.expected !== undefined && evidence.expected !== raw.totalGroups) {
    throw new Error('告警快照或总组数发生变化')
  }
  if (evidence.asOf && evidence.asOf !== raw.asOf) throw new Error('告警快照观测时间发生变化')
  evidence.snapshotId = raw.snapshotId
  evidence.expected = raw.totalGroups
  evidence.asOf = raw.asOf
  if (!Number.isSafeInteger(raw.totalAlerts) || raw.totalAlerts < 0
    || evidence.expectedAlerts !== undefined && evidence.expectedAlerts !== raw.totalAlerts) {
    throw new Error('告警总条数缺失或变化')
  }
  evidence.expectedAlerts = raw.totalAlerts
  return raw
}

async function collectGroups(read: ReadPage, scope: AlertScope, evidence: AlertEvidence) {
  const keys = new Set<string>()
  for (let pageNum = 1; ; pageNum++) {
    const request = { ...scope, pageNum, pageSize: 100, ...(evidence.snapshotId ? { snapshotId: evidence.snapshotId } : {}) }
    const page = readGroupPage(await read('list_detect_alert', request), evidence)
    for (const group of page.groups) {
      if (typeof group.groupKey !== 'string' || keys.has(group.groupKey)) throw new Error('告警组缺少唯一groupKey，未猜字段或去重')
      keys.add(group.groupKey)
      evidence.groups.push(group)
    }
    if (evidence.groups.length > page.totalGroups || !page.groups.length && evidence.groups.length < page.totalGroups) {
      throw new Error('告警组分页未完整返回')
    }
    if (evidence.groups.length === page.totalGroups) return
  }
}

function readMemberPage(raw: unknown, snapshotId: string | undefined, groupKey: string, total: number | undefined) {
  if (!object(raw) || raw.truncated === true
    || raw.snapshotId !== undefined && raw.snapshotId !== snapshotId
    || raw.groupKey !== undefined && raw.groupKey !== groupKey) throw new Error('告警成员返回截断、错组或快照变化')
  // 只接受明确且不冲突的结构化列表；未知合同会保留本组的部分证据。
  const listFields = ['items', 'members', 'rows', 'records'].filter(key => Array.isArray(raw[key]))
  if (listFields.length !== 1) throw new Error('告警成员列表合同未知或歧义；原回执已保存，未宣称成员完整')
  const pageTotal = raw.total ?? raw.totalAlerts
  if (pageTotal !== undefined && (!Number.isSafeInteger(pageTotal) || pageTotal < 0 || total !== undefined && total !== pageTotal)) {
    throw new Error('告警成员总数无效或变化')
  }
  return { page: raw, items: raw[listFields[0]] as Value[], total: pageTotal ?? total }
}

function appendMembers(record: MemberRecord, items: Value[], seen: Set<string>) {
  for (const member of items) {
    let key: string
    if (typeof member.alertId === 'string' || Number.isSafeInteger(member.alertId)) key = `alert:${member.alertId}`
    else if (typeof member.id === 'string' || Number.isSafeInteger(member.id)) key = `id:${member.id}`
    else key = JSON.stringify(member)
    if (seen.has(key)) throw new Error('告警成员跨页重复，未以去重掩盖分页异常')
    seen.add(key)
    record.items.push(member)
  }
}

function nextMemberPage(page: Value, total: number | undefined, count: number, receivedCount: number, seen: Set<string>) {
  if (total !== undefined && count > total) throw new Error('告警成员条数超过声明总数')
  if (Object.hasOwn(page, 'nextCursor')) {
    const next = page.nextCursor
    if (next !== null && next !== undefined && next !== '') {
      if (typeof next !== 'string' || !receivedCount || seen.has(next)) throw new Error('告警成员游标无效、重复或未推进')
      seen.add(next)
      return { cursor: next, done: false }
    }
    if (total !== undefined && count !== total) throw new Error('告警成员游标提前结束，未完整返回')
    return { done: true }
  }
  if (total === undefined) throw new Error('告警成员没有可核终止游标或总数，不将首页当完整结果')
  if (count === total) return { done: true }
  if (!receivedCount) throw new Error('告警成员分页提前为空，未完整返回')
  return { done: false }
}

async function collectMembers(read: ReadPage, scope: AlertScope, snapshotId: string | undefined, record: MemberRecord) {
  const seenMembers = new Set<string>(), seenCursors = new Set<string>()
  let cursor: string | undefined, total: number | undefined
  for (let pageNum = 1; ; pageNum++) {
    const request = { ...scope, snapshotId, groupKey: record.groupKey, pageNum, pageSize: 100, ...(cursor ? { cursor } : {}) }
    const received = readMemberPage(await read('get_detect_alert_group_members', request), snapshotId, record.groupKey, total)
    total = received.total
    appendMembers(record, received.items, seenMembers)
    const next = nextMemberPage(received.page, total, record.items.length, received.items.length, seenCursors)
    if (next.done) break
    cursor = next.cursor ?? cursor
  }
  record.complete = true
}

export async function collectAlertEvidence(read: ReadPage, scope: AlertScope, evidence: AlertEvidence) {
  await collectGroups(read, scope, evidence)
  let count = 0
  for (const group of evidence.groups) {
    const memberRecord = { groupKey: group.groupKey, items: [], complete: false }
    evidence.members.push(memberRecord)
    await collectMembers(read, scope, evidence.snapshotId, memberRecord)
    count += memberRecord.items.length
  }
  if (count !== evidence.expectedAlerts) throw new Error('完整组成员数与快照总告警数不一致，保留覆盖缺口')
  return count
}
