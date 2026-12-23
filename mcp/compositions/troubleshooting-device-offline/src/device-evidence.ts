import { isIP } from 'node:net'
import { normalizeDiagnosticAtoms } from '@harness-platform/security-operations/diagnostic-atoms.ts'
import { evaluateCandidate } from '@harness-platform/security-operations/diagnostic-context.ts'

type Value = Record<string, any>
type Criterion = { predicate: string; value: string | boolean }
type Rule = { id: string; title: string; type: 'root_cause' | 'observation' | 'identity'; support: Criterion[]; confirm: Criterion[]; refute: Criterion[] }
const criterion = (predicate: string, value: string | boolean) => ({ predicate, value })

// 业务标签只提供线索。确认条件由同一对象、时段和原始回执中的明确观测提供。
export const candidateRules: Rule[] = [
  { id: 'device-offline', title: '设备离线', type: 'root_cause',
    support: [criterion('soc-online', false), criterion('target-power-state', 'off')],
    confirm: [criterion('target-power-state', 'off'), criterion('management-state', 'unreachable')],
    refute: [criterion('target-power-state', 'on'), criterion('management-state', 'reachable'), criterion('soc-online', true)] },
  { id: 'management-unreachable', title: '管理地址没有回应', type: 'observation',
    support: [criterion('management-state', 'unreachable')], confirm: [criterion('management-state', 'unreachable')],
    refute: [criterion('management-state', 'reachable')] },
  { id: 'collection-interrupted', title: '设备数据采集中断', type: 'root_cause',
    support: [criterion('collection-state', 'interrupted')],
    confirm: [criterion('collection-state', 'interrupted'), criterion('collection-authentication', 'failed')],
    refute: [criterion('collection-state', 'healthy')] },
  { id: 'network-link-abnormal', title: '设备的网络连接中断', type: 'root_cause',
    support: [criterion('network-state', 'unreachable'), criterion('interface-carrier', 'down')],
    confirm: [criterion('interface-carrier', 'down'), criterion('adjacent-link-state', 'down')],
    refute: [criterion('interface-carrier', 'up'), criterion('adjacent-link-state', 'up')] },
  { id: 'soc-data-not-updated', title: 'SOC 没有及时更新设备状态', type: 'root_cause',
    support: [criterion('synchronization-state', 'stale')],
    confirm: [criterion('synchronization-state', 'stale'), criterion('collection-state', 'healthy')],
    refute: [criterion('synchronization-state', 'current')] },
  { id: 'identity-gap', title: '同一地址匹配到多台设备', type: 'identity',
    support: [criterion('identity-state', 'ambiguous')], confirm: [criterion('identity-state', 'ambiguous')],
    refute: [criterion('identity-state', 'unique')] },
]
const disabledNic = [criterion('interface-admin-state', 'disabled'), criterion('interface-change', 'disabled')]
const stoppedService = [criterion('collection-state', 'interrupted'), criterion('collection-service-state', 'stopped')]
const sourcePredicates = {
  status: new Set(['management-state', 'target-management-state', 'target-power-state', 'network-state', 'interface-carrier',
    'adjacent-link-state', 'interface-admin-state', 'interface-change', 'synchronization-state', 'collection-state']),
  task: new Set(['collection-state', 'collection-authentication', 'collection-service-state', 'synchronization-state']),
}
const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0 && value.length <= 128
export const databaseTime = (value: unknown): value is string => typeof value === 'string'
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(value) && Number.isFinite(Date.parse(value + 'Z'))
const timed = (value: unknown) => typeof value === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value))

function inWindow(value: string, scope: Value, receipt: Value) {
  const window = scope.history_window
  const at = Date.parse(value)
  return timed(value) && at >= Date.parse(window.from) && at <= Date.parse(receipt.received_at)
    && (!scope.time.fault_started_at || at >= Date.parse(scope.time.fault_started_at))
    && (!scope.time.query_window || at < Date.parse(window.to))
}

// Count only tasks explicitly tied to the same stopped collector in this receipt.
// Other devices must not contribute atoms to the device being diagnosed.
function affectedDevices(items: Value[], stop: Value) {
  if (!text(stop.collectorId) || !text(stop.processId) || !text(stop.taskId)) return
  const affected = new Set<string>()
  const conflicts = new Set<string>()
  const tasks = new Map<string, string>()
  for (const row of items) {
    if (row?.collectorId !== stop.collectorId || row.processId !== stop.processId || row.sourceId !== stop.sourceId || !usable(row)
      || row.assetId != null && row.objectId !== 'asset:' + row.assetId
      || row.validity !== 'VALID' || row.applicability !== 'applicable' || !timed(row.observedAt)
      || !/^asset:[1-9][0-9]*$/u.test(row.objectId) || Date.parse(row.observedAt) < Date.parse(stop.observedAt)) continue
    if (row.predicate === 'collection-service-state' && row.value !== 'stopped') return
    if (row.predicate !== 'collection-state') continue
    if (row.value !== 'interrupted') { conflicts.add(row.objectId); continue }
    if (Date.parse(row.observedAt) !== Date.parse(stop.observedAt) || !text(row.taskId)) continue
    if (tasks.has(row.taskId) && tasks.get(row.taskId) !== row.objectId) return
    tasks.set(row.taskId, row.objectId)
    affected.add(row.objectId)
  }
  for (const id of conflicts) affected.delete(id)
  if (tasks.get(stop.taskId) === stop.objectId && affected.has(stop.objectId) && affected.size > 1) return affected.size
}

function assetRecords(payload: Value, scope: Value, receipt: Value, assetId: number, ip: string) {
  const items = payload.evidence?.items ?? payload.items
  if (!usable(payload.evidence ?? {}) || !Array.isArray(items)) return []
  const atoms = normalizeDiagnosticAtoms(payload, { objectId: 'asset:' + assetId, sourceId: receipt.serverId, receiptId: receipt.id })
  return atoms.flatMap((atom: Value) => {
    const item = items[Number(atom.id.split(':').at(-1))]
    if (!usable(item) || !inWindow(atom.observed_at, scope, receipt) || !text(atom.value)
      || item.assetId != null && String(item.assetId) !== String(assetId) || item.ip != null && item.ip !== ip) return []
    return [{ item, atom }]
  })
}

const protectedPort = (item: Value) => item.predicate === 'aggregation-role' && item.value === 'standby'
  || item.predicate === 'stp-state' && item.value === 'blocking'

// 只消费现有 evidence.items 合同。可选字段必须在真实回执中给出，不从状态字符串或查询错误猜测。
export function deviceAtoms(payload: Value, source: keyof typeof sourcePredicates, scope: Value, receipt: Value) {
  // 查询成功返回的任务失败状态，与查询接口失败是两件事。
  const envelope = source === 'task' && payload.status === 'FAILED' ? { ...payload, status: undefined } : payload
  if (!usable(envelope)) return []
  const items = payload.evidence?.items ?? payload.items
  const records = assetRecords(payload, scope, receipt, scope.asset.assetId, scope.asset.ip)
  const protectedNames = new Set(records.filter(({ item }) => protectedPort(item) || invalidSegment(item) || candidateOnly(item))
    .map(({ item }) => item.interfaceName).filter(text))
  const impacts = new Map<string, number | undefined>()
  return records.flatMap(({ atom, item }) => {
    if (!sourcePredicates[source].has(atom.predicate)
      || source === 'task' && item.deviceId != null && item.deviceId !== payload.deviceId) return []
    if (['interface-admin-state', 'interface-change', 'interface-carrier', 'adjacent-link-state'].includes(atom.predicate)
      && (item.ip !== scope.asset.ip || !text(item.interfaceName) || protectedNames.has(item.interfaceName)
        || item.ifIndex != null && (!Number.isSafeInteger(item.ifIndex) || item.ifIndex < 1))) return []
    if (atom.predicate === 'interface-change' && !text(item.eventId)) return []
    const predicate = atom.predicate === 'target-management-state' ? 'management-state' : atom.predicate
    const task = source === 'task' ? [item.collectorId, item.processId, item.taskId] : []
    if (task.some(value => value != null && !text(value))) return []
    const binding = JSON.stringify(task)
    if (source === 'task' && predicate === 'collection-service-state' && atom.value === 'stopped') {
      const group = JSON.stringify([binding, atom.source_id, atom.observed_at])
      if (!impacts.has(group)) impacts.set(group, affectedDevices(items, item))
      atom.affected_devices = impacts.get(group) ?? null
    }
    return [{ ...atom, predicate, ...(source === 'task' && { task_binding: binding }), ...(text(item.interfaceName) && { interface_name: item.interfaceName }),
      ...(item.ifIndex != null && { if_index: item.ifIndex }), ...(text(item.eventId) && { event_id: item.eventId }) }]
  })
}

export const usable = (payload: Value) => !payload.error && payload.success !== false && payload.complete !== false
  && payload.cached !== true && payload.truncated !== true && payload.collected !== false
  && !/^(?:FAILED|ERROR|UNAVAILABLE|NOT_COLLECTED|CONFLICT|PARTIAL|NOT_SUPPORTED|DENIED)$/i.test(String(payload.status ?? ''))

// A binding identifies a managed device, not the process or network address doing the polling.
export function bindingCondition(device: Value) {
  if (device.enabled === false || device.enabled === 0) return '这台设备的采集任务当前已停用。'
  if (device.paused === true || device.paused === 1) return '这台设备的采集任务当前已暂停。'
}

export function disabledPlugins(payload: Value) {
  const plugins = payload.collectionConfig
  if (!usable(payload) || !Array.isArray(plugins) || !plugins.length
      || !plugins.every(row => text(row?.pluginId) && (row.enabled === false || row.enabled === 0))
      || new Set(plugins.map(row => row.pluginId)).size !== plugins.length) return
  return 'SOC 列出的 ' + plugins.length + ' 个采集插件当前均未启用。'
}

export function statusSignals(payload: Value, scope: Value, receipt: Value) {
  const state = payload.stateEvidence ?? {}
  const signals: Value[] = Array.isArray(state.signals) && usable(payload) && usable(state) ? state.signals.filter(Boolean) : []
  const local = state.timeBasis === 'DATABASE_LOCAL'
  // 同一 SOC 时钟内比较先后，原始时间按原样保存，不把查询时刻当成心跳。
  const instant = (value: string) => local && databaseTime(value) ? value + 'Z' : value
  // CURRENT and validUntil use the database's own clock. Never infer a timezone
  // from the gap between the collector and the machine running this workflow.
  const localNow = local && !scope.time.query_window && databaseTime(state.evaluatedAt) ? Date.parse(instant(state.evaluatedAt)) : NaN
  const relevant = (signal: Value) => {
    if (!Number.isFinite(localNow) || signal.validity !== 'CURRENT') return inWindow(instant(signal.observedAt), scope, receipt)
    const observed = Date.parse(instant(signal.observedAt))
    return databaseTime(signal.observedAt) && observed <= localNow && localNow - observed <= 600_000
  }
  const ordered = (a: Value, b: Value) => Date.parse(instant(b.observedAt)) - Date.parse(instant(a.observedAt))
  const heartbeats = signals.filter(signal => ['soc-heartbeat', 'AGENT_HEARTBEAT'].includes(signal.source)
    && ['CURRENT', 'VALID', 'EXPIRED'].includes(signal.validity) && timed(instant(signal.observedAt))
    && (signal.validity !== 'EXPIRED' || scope.time.query_window ? relevant(signal)
      : Date.parse(instant(signal.observedAt)) <= Date.parse(receipt.received_at)))
  const observations = signals.filter(signal => {
    if (!text(signal.source) || typeof signal.supportsOnline !== 'boolean' || !relevant(signal)) return false
    if (signal.validity === 'VALID') return true
    if (signal.validity !== 'CURRENT') return false
    const times = [signal.observedAt, state.evaluatedAt, signal.validUntil]
    if (!times.every(local ? databaseTime : timed)) return false
    const [observed, evaluated, until] = times.map(value => Date.parse(instant(value)))
    if (!(observed <= evaluated && evaluated < until)) return false
    if (signal.source === 'PROBE_OR_COLLECTION_CONFIRMATION') return signal.outcome === (signal.supportsOnline ? 'reachable' : 'unreachable')
    return ['COLLECTION', 'AGENT_HEARTBEAT', 'ARP'].includes(signal.source) && signal.supportsOnline === true
  }).sort(ordered)
  const atoms = observations.map((signal, index) => ({ id: receipt.id + ':signal:' + index, object_id: 'asset:' + scope.asset.assetId,
    predicate: 'soc-online', source_id: signal.source, receipt_id: receipt.id, value: signal.supportsOnline, observed_at: signal.observedAt,
    applicability: 'applicable', result: 'observed', provenance_verified: true, ...(local && { time_basis: 'DATABASE_LOCAL' }) }))
  const values = new Set(observations.map(signal => signal.supportsOnline))
  for (const label of [payload.online, state.online]) {
    if (label === true || label === 'online') values.add(true)
    if (label === false || label === 'offline') values.add(false)
  }
  const heartbeat = heartbeats.filter(signal => signal.validity === 'EXPIRED' || observations.includes(signal)).sort(ordered)[0]
  return { atoms, current_observation: !scope.time.query_window && values.size === 1 ? observations[0] ?? null : null,
    heartbeat_observation: heartbeat ?? null, conflicts: values.size > 1 ? [{ reason: 'SOC 的设备状态与同一时段的观测记录不一致。' }] : [] }
}

export function identityAtom(count: number, assetId: number | undefined, receipt: Value) {
  if (!count) return []
  return [{ id: receipt.id + ':identity', object_id: assetId ? 'asset:' + assetId : 'asset:unresolved', predicate: 'identity-state',
    source_id: receipt.serverId, receipt_id: receipt.id, value: count === 1 ? 'unique' : 'ambiguous',
    // 这里核实的是当前台账条数，取回记录的时刻不是设备状态的观测时间。
    observed_at: receipt.received_at, applicability: 'applicable', result: 'observed', provenance_verified: true }]
}

const key = (atom: Value) => JSON.stringify([atom.receipt_id, atom.source_id, atom.interface_name, atom.if_index, atom.task_binding, Date.parse(atom.observed_at)])
const pair = (atom: Value, criterion: Criterion) => atom.predicate === criterion.predicate && atom.value === criterion.value
function proof(rule: Rule, atoms: Value[]) {
  const choices = [rule.confirm]
  if (rule.id === 'network-link-abnormal') choices.unshift(disabledNic)
  if (rule.id === 'collection-interrupted') choices.push(stoppedService)
  for (const criteria of choices) {
    for (const first of atoms.filter(atom => pair(atom, criteria[0]))) {
      if (rule.id === 'network-link-abnormal' && !first.interface_name) continue
      const group = atoms.filter(atom => key(atom) === key(first))
      if (criteria.every(match => group.some(atom => pair(atom, match)))) return { first, criteria, group }
    }
  }
}

function confirmedMessage(id: string, first: Value, criteria: Criterion[]) {
  if (criteria === disabledNic) return '设备网卡 ' + first.interface_name + ' 已停用，有对应的停用记录。'
  if (criteria === stoppedService) return '采集服务已停止，该设备的采集任务已中断。'
  switch (id) {
    case 'device-offline': return '电源记录显示设备已关机，同一时刻管理地址也没有回应。'
    case 'collection-interrupted': return '采集账号认证失败，该设备的采集任务已中断。'
    case 'network-link-abnormal': return '设备接口 ' + first.interface_name + ' 与对端都报告连接断开。'
    case 'soc-data-not-updated': return '采集任务运行正常，但 SOC 的设备状态没有同步更新。'
    case 'identity-gap': return '同一地址匹配到多台设备，需要先选定要查的设备。'
    default: return '管理地址没有回应，单凭这一点无法判断设备是否关机。'
  }
}

export function assessDevice(facts: Value[], objectId: string) {
  const byId = new Map<string, Value>()
  for (const fact of facts) for (const atom of fact.atoms ?? []) {
    if (atom.object_id !== objectId) continue
    byId.set(atom.id, atom.time_basis === 'DATABASE_LOCAL' && databaseTime(atom.observed_at)
      ? { ...atom, observed_at: atom.observed_at + 'Z' } : atom)
  }
  const atoms = [...byId.values()]
  return candidateRules.map(rule => {
    const found = proof(rule, atoms)
    const confirmed = found?.criteria ?? rule.confirm
    const scoped = !found?.first.interface_name ? atoms : atoms.filter(atom => atom.interface_name === found.first.interface_name)
    // 平台的通用判据只校验对象和时刻。此处再约束来源、原始回执和接口，防止跨设备端口拼接。
    const evidence = scoped.filter(atom => !confirmed.some(match => pair(atom, match))
      || found?.group.includes(atom) || rule.support.some(match => pair(atom, match)))
    const result = evaluateCandidate({ ...rule, confirm: confirmed }, evidence as any, objectId, [])
    if (result.status === 'confirmed' && !found) {
      result.status = result.support_evidence_ids.length ? 'supported' : 'unknown'
      result.confirmation_evidence_ids = []
    }
    if (found && result.status === 'confirmed') {
      result.confirmation_evidence_ids = found.group.filter(atom => confirmed.some(match => pair(atom, match))).map(atom => atom.id)
      const conflict = scoped.filter(atom => rule.refute.some(match => pair(atom, match)) && Date.parse(atom.observed_at) >= Date.parse(found.first.observed_at)
        || confirmed.some(match => atom.predicate === match.predicate && atom.value !== match.value) && Date.parse(atom.observed_at) >= Date.parse(found.first.observed_at))
      if (conflict.length) {
        result.status = 'conflict'
        result.conflicts = conflict.map(atom => atom.id)
      }
    }
    const relevant = new Set([...result.support_evidence_ids, ...result.confirmation_evidence_ids, ...result.refutation_evidence_ids, ...result.conflicts])
    const evidence_ids = facts.filter(fact => fact.atoms?.some((atom: Value) => relevant.has(atom.id))).map(fact => fact.id)
    const impacted = found?.criteria === stoppedService && found.group.find(row => row.affected_devices)?.affected_devices
    const message = result.status === 'confirmed' && found ? confirmedMessage(rule.id, found.first, confirmed)
      + (impacted ? '同一采集进程负责的 ' + impacted + ' 台设备在同一时间中断了采集。' : '')
      : result.status === 'conflict' ? '同一设备的记录不一致，需要核对记录来源和时间。'
      : result.status === 'supported' ? '查到了异常记录，还不能确定原因。'
      : result.status === 'refuted' ? '查到的记录与这个原因不符。' : '没有足够的记录判断这一项。'
    const title = result.status === 'confirmed' && found ? message.split(/[，。]/u)[0] : result.title
    return { ...result, title, type: rule.type, message, evidence_ids,
      support: { status: result.support_evidence_ids.length ? 'supported' : 'unknown', evidence_ids: result.support_evidence_ids },
      refutation: { status: result.refutation_evidence_ids.length ? 'refuted' : 'unknown', evidence_ids: result.refutation_evidence_ids } }
  })
}

export const eventRead = { serverId: 'ai-soc-event', operation: 'search_event_evidence', classUid: 4001, size: 8 }
// Only an explicit, complete empty inventory response permits an IP-only history check.
// Keep the device unresolved so this path cannot enable asset, alert or collection reads.
export function unregisteredEventIp(context: Value): string | undefined {
  const { input, scope, read_sources, facts, receipts, authentication_blocker } = context.shared
  const ip = input?.asset?.ip
  if (scope.asset || !isIP(ip) || input.observer || Object.keys(input.asset).length !== 1
    || scope.requested?.asset?.ip !== ip || scope.requested.observer || Object.keys(scope.requested.asset).length !== 1
    || read_sources.event !== eventRead.serverId || authentication_blocker) return
  const resolutions = Object.values<Value>(facts).filter(fact => fact.run_id === context.runId && fact.check === 'resolve')
  const [fact] = resolutions
  if (resolutions.length !== 1 || fact.ready !== false || fact.execution_status !== 'completed' || fact.status !== 'unknown'
    || fact.exact_matches?.asset !== 0 || fact.candidates?.asset?.length !== 0 || fact.raw_receipt_refs?.length !== 1) return
  const [ref] = fact.raw_receipt_refs, row = receipts[ref.receipt_id], reply = row?.receipt
  if (ref.run_id !== context.runId || ref.node_id !== fact.id || row?.serverId !== read_sources.master
    || row?.operation !== 'list_soc_asset' || row.arguments?.ip !== ip || row.arguments.pageNum !== 1
    || !row.response_received || row.error || ![0, 200, '0', '200'].includes(reply?.code) || !usable(reply)
    || reply.total !== 0 || !Array.isArray(reply.rows) || reply.rows.length || reply.data != null) return
  return ip
}

export function eventQuery(scope: Value, logs: boolean, ip = scope.asset.ip) {
  const { from, to } = scope.history_window
  const key = logs ? 'ocsf.device.ip' : 'ocsf.src_endpoint.ip'
  return { body: { from: Date.parse(from), to: Date.parse(to), size: eventRead.size, classUid: eventRead.classUid,
    filters: { [key]: [ip] } } }
}

// 只保留归属、时间和网络端点等判断字段。上游游标与完整日志正文不进入聊天、进度或 Run。
export function eventReceipt(reply: Value) {
  const page = reply?.data
  if (!Array.isArray(page?.observations)) return { code: reply?.code, data: null }
  return { code: reply.code, data: { complete: page.complete, cursor_present: Boolean(page.cursor), returned: page.observations.length,
    observations: page.observations.slice(0, eventRead.size).map((row: Value) => {
      const origin = row?.source, o = origin?.ocsf
      return { id: row?.id, index: row?.index, source_asset_id: origin?.source_asset_id, time: origin?.time, class_uid: o?.class_uid,
        device_ip: o?.device?.ip, observed: o?.time, source_ip: o?.src_endpoint?.ip, target_ip: o?.dst_endpoint?.ip }
    }) } }
}

export function deviceEvents(reply: Value, scope: Value, logs: boolean, addressOnly?: string) {
  const ip = addressOnly ?? scope.asset.ip
  const page = eventReceipt(reply).data
  if (!page || typeof page.complete !== 'boolean' || page.returned > eventRead.size || page.complete && page.cursor_present) {
    throw new Error('SOC 返回的通信事件列表或分页信息不完整。')
  }
  const { from, to } = scope.history_window
  const seen = new Set<string>()
  const matches = page.observations.filter((row: Value) => {
    const id = JSON.stringify([row.index, row.id])
    if (!text(row.index) || !text(row.id) || seen.has(id) || row.class_uid !== eventRead.classUid || !Number.isSafeInteger(row.time)
      || row.observed !== row.time || row.time < Date.parse(from) || row.time > Date.parse(to)
      || !isIP(row.source_ip ?? '') || !isIP(row.target_ip ?? '')) return false
    if ((logs ? row.device_ip : row.source_ip) !== ip) return false
    if (logs && !addressOnly && row.source_asset_id !== scope.asset.assetId) return false
    seen.add(id)
    return true
  })
  const subject = addressOnly ? (logs ? '设备地址为 ' + ip + ' 的网络日志' : '源地址为 ' + ip + ' 的通信记录')
    : logs ? '该设备上报的网络日志' : '以该地址为来源的通信记录'
  const message = matches.length ? '查到 ' + matches.length + ' 条' + subject + '。'
    : page.complete && !page.returned ? '所查时段没有找到' + subject + '。' : '返回的数据中没有能核实的' + subject + '。'
  return { ...scope.history_window, message, matched: matches.length, rejected: page.returned - matches.length,
    complete: page.complete && page.returned === matches.length, observations: matches }
}

// IP 对查询只说明可能经过哪些设备。保留原有分段，不把两条不连续的记录补成一条路线。
const invalidSegment = (edge: Value) => edge.binding_conflict || edge.observation_conflict
  || edge.active === false || edge.standby === true || edge.non_forwarding === true || /^(standby|backup)$/i.test(edge.role ?? '')
  || edge.natApplied === true || edge.natCandidates?.length || edge.translation_unresolved
  || /nat_snapshot_pending|nat_publication_incomplete|vip_unresolved/i.test(String(edge.reason ?? ''))
  || Array.isArray(edge.missingEvidence) && edge.missingEvidence.some((row: Value) => row?.evidenceType === 'nat_snapshot')
const candidateOnly = (edge: Value) => edge.candidate === true || /^candidate$/i.test(edge.scope ?? '')

export function observerPath(payload: Value, scope: Value) {
  const { observer, asset } = scope
  const { diagnosis, networkPath } = payload ?? {}
  if (!observer || !asset || !diagnosis || !Array.isArray(networkPath?.candidates)
    || !usable(payload) || !usable(diagnosis) || diagnosis.sourceIp !== observer.ip || diagnosis.targetIp !== asset.ip
    || [payload, diagnosis, networkPath].some(row => invalidSegment(row) || row.viaSrcIp && row.viaSrcIp !== observer.ip
      || row.viaDstIp && row.viaDstIp !== asset.ip || row.srcIp && row.srcIp !== observer.ip || row.dstIp && row.dstIp !== asset.ip)) return
  const node = (id: unknown) => {
    if (typeof id !== 'string' || !/^[\w.:-]{1,96}$/u.test(id)) return
    const label = networkPath.deviceLabels?.[id]
    const ip = id === 'asset:' + observer.assetId ? observer.ip : id === 'asset:' + asset.assetId ? asset.ip : ''
    return { id, ip, name: text(label) ? label : '' }
  }
  const rows = (value: unknown): Value[] => Array.isArray(value) ? value.filter(row => row && typeof row === 'object') : []
  const candidates = rows(networkPath.candidates).flatMap(candidate => {
    if (invalidSegment(candidate)) return []
    const sections = rows(candidate.sections).flatMap(section => {
      if (invalidSegment(section)) return []
      const steps = rows(section.steps).flatMap(step => {
        const from = node(step.from), to = node(step.to)
        if (invalidSegment(step) || !from || !to || from.id === to.id || from.id === 'asset:' + asset.assetId || to.id === 'asset:' + observer.assetId
          || !text(step.evidence) || step.direction && step.direction !== 'forward') return []
        return [{ from, to, direction: 'forward', fromPort: text(step.fromPort) ? step.fromPort : '',
          toPort: text(step.toPort) ? step.toPort : '', evidence: step.evidence }]
      })
      return steps.length ? [{ steps }] : []
    })
    return sections.length ? [{ complete: false, sections }] : []
  })
  if (!candidates.length) return
  // Expose only explicit asset references, never a topology label parsed as an address.
  const members = new Map<string, Value>()
  for (const candidate of candidates) for (const section of candidate.sections) for (const step of section.steps) {
    for (const end of [step.from, step.to]) {
      const id = /^asset:([1-9]\d*)$/u.exec(end.id)?.[1]
      if (id && !end.ip && Number.isSafeInteger(Number(id))) members.set(id, { ...end, id })
    }
  }
  return { candidates, devices: [...members.values()], firewall_ids: [], gaps: [] }
}

// 采集路径仅有 IP 对。即使两侧同时报告断开，也不能据此认领某次丢失的心跳。
function observedLink(link: Value, edge: Value, reply: Value, scope: Value, receipt: Value) {
  const readings = (end: Value, direction: string) => {
    if (!end.interface) return []
    const id = Number(end.id.replace(/^asset:/u, ''))
    return assetRecords(reply, scope, receipt, id, end.ip).flatMap(({ item, atom }) => {
      if (item.interfaceName !== end.interface || item.ifIndex != null && item.ifIndex !== end.ifIndex
        || item.direction != null && item.direction !== direction || item.vlan != null && item.vlan !== link.vlan
        || !(atom.predicate === 'interface-carrier' && ['up', 'down'].includes(atom.value) || protectedPort(item))) return []
      if (invalidSegment(item) || candidateOnly(item)) { link.binding_conflict = true; return [] }
      return [{ predicate: atom.predicate, value: atom.value, interface_name: end.interface,
        observed_at: atom.observed_at, source_id: atom.source_id, evidence_id: atom.id,
        ...(item.ifIndex && { if_index: item.ifIndex }), ...(item.vlan && { vlan: item.vlan }) }]
    })
  }
  const left = readings(link.from, 'out'), right = readings(link.to, 'in')
  if (left.length) link.from.observations = left
  if (right.length) link.to.observations = right
  if (link.binding_conflict) return
  const all = [...left, ...right]
  if (all.some(protectedPort)) {
    link.non_forwarding = true
    link.message = '采集路径有备用或生成树保护接口，需要核对实际转发接口。'
    return
  }
  const states = new Set(all.map(row => row.value))
  const reported = [edge.status, edge.state].map(value => String(value ?? '').toLowerCase())
  if (states.size > 1 || reported.includes('up') && states.has('down') || reported.includes('down') && states.has('up')) {
    link.observation_conflict = true
    link.message = '接口与链路记录不一致，请核对两侧状态和观测时间。'
    return
  }
  if (!states.has('down')) return
  for (const a of left) {
    const b = right.find(row => row.evidence_id !== a.evidence_id && Date.parse(row.observed_at) === Date.parse(a.observed_at))
    if (!b) continue
    link.status = 'abnormal'
    link.observed_at = a.observed_at
    link.evidence_ids = [a.evidence_id, b.evidence_id]
    link.message = '这段配置路径两端的接口同时报告断开，请检查两侧接口和连接线。'
    return
  }
}

export function collectionRoute(reply: Value, source: Value, target: Value, scope?: Value, receipt?: Value) {
  const diagnosis = reply?.diagnosis
  if (!diagnosis || !Array.isArray(reply.routeOnlyPath) || !reply.routeOnlyPath.length || reply.routeOnlyPath.length > 12
    || !Array.isArray(reply.edges) || diagnosis.sourceIp !== source.ip || diagnosis.targetIp !== target.ip
    || [reply, diagnosis].some(row => !usable(row) || invalidSegment(row) || candidateOnly(row)
      || row.srcIp && row.srcIp !== source.ip || row.dstIp && row.dstIp !== target.ip
      || row.viaSrcIp && row.viaSrcIp !== source.ip || row.viaDstIp && row.viaDstIp !== target.ip)) return
  const endpoint = (asset: Value) => ({ id: 'asset:' + asset.assetId, ip: asset.ip, name: asset.hostname || asset.ip })
  const devices = []
  for (const hop of reply.routeOnlyPath) {
    const id = String(hop?.deviceId ?? hop?.id ?? '')
    if (!hop || !usable(hop) || invalidSegment(hop) || candidateOnly(hop) || !/^[1-9]\d*$/u.test(id) || !Number.isSafeInteger(Number(id)) || hop.assetId != null && String(hop.assetId) !== id
      || [source.assetId, target.assetId].includes(Number(id)) || isIP(hop.ip ?? '') !== 4
      || hop.managementIp && hop.managementIp !== hop.ip || hop.deviceIp && hop.deviceIp !== hop.ip) return
    devices.push({ id, ip: hop.ip, name: text(hop.name) ? hop.name : hop.ip })
  }
  const nodes = [endpoint(source), ...devices, endpoint(target)]
  if (new Set(nodes.map(n => n.id)).size !== nodes.length || new Set(nodes.map(n => n.ip)).size !== nodes.length) return
  const bind = (node: Value, port: unknown, index: number) => ({ ...node,
    ...(text(port) && { interface: port }), ...(Number.isSafeInteger(index) && index > 0 && { ifIndex: index }) })
  const link_checks = []
  for (let i = 1; i < nodes.length; i++) {
    const a = nodes[i - 1], b = nodes[i]
    const edges = reply.edges.filter((e: Value) => String(e?.source ?? e?.from) === a.id && String(e?.target ?? e?.to) === b.id)
    const e = edges[0]
    if (edges.length !== 1 || !usable(e) || invalidSegment(e) || candidateOnly(e) || e.direction && e.direction !== 'forward' || e.ip && e.ip !== a.ip
      || e.from != null && String(e.from) !== a.id || e.to != null && String(e.to) !== b.id
      || e.binding_conflict || e.interface && e.interface !== e.fromPort) return
    const link = { object: a.name + ' → ' + b.name, direction: 'forward', status: 'unknown',
      ...(Number.isInteger(e.vlan) && e.vlan > 0 && e.vlan < 4095 && { vlan: e.vlan }),
      from: bind(a, e.fromPort, e.ifIndex), to: bind(b, e.toPort, e.peerIfIndex) }
    if (scope && receipt) observedLink(link, e, reply, scope, receipt)
    link_checks.push(link)
  }
  return { business_path: { complete: true, nodes, devices, status: 'unknown' }, link_checks }
}
