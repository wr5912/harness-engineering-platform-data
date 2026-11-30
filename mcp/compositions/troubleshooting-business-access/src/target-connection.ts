import { isIP } from 'node:net'
import { targetConnectionRead } from './tool-pool-v1.ts'

type Value = Record<string, any>
export const targetConnectionCheck = 'targetConnection'
const object = (v: unknown): v is Value => v !== null && typeof v === 'object' && !Array.isArray(v)
const id = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const port = (v: unknown): v is number => id(v) && v <= 65535
const code = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(v)
const hostName = (v: unknown): v is string => typeof v === 'string' && /^[\w.-]{1,253}$/.test(v)
const mac = (v: unknown): string => typeof v === 'string' && /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(v) ? v.toLowerCase() : ''
const fromIso = (v: unknown) => typeof v === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(v) ? Date.parse(v) : NaN
const tcpClass = 4001
const sysmonChannel = 'Microsoft-Windows-Sysmon/Operational'

function uniqueResolvedSource(identity: Value, source: Value) {
  const { selected, candidates, ownership } = identity
  if (!id(selected?.assetId) || selected.ip !== source.ip || source.assetId !== undefined && selected.assetId !== source.assetId
    || !Array.isArray(candidates) || candidates.some(row => !id(row?.assetId) || row.ip !== source.ip)
    || new Set(candidates.map(row => row.assetId)).size !== candidates.length
    || !candidates.some(row => row.assetId === selected.assetId)) return false
  if (candidates.length === 1) return true
  // 显式 ID 的候选保留完整台账。只使用端点解析已核实的直属归属，不按同 IP 或名称合并。
  if (source.assetId === undefined || !['host', 'server'].includes(String(selected.assetType).trim().toLowerCase()) || !Array.isArray(ownership)) return false
  return candidates.every(row => {
    if (row.assetId === selected.assetId) return true
    const parents = ownership.filter(edge => edge?.componentAssetId === row.assetId)
    return row.hostAssetId === selected.assetId && parents.length === 1 && parents[0].hostAssetId === selected.assetId
  })
}

/** 本轮条件。路径配线未知不否定本机可观测；已发现的地址转换/归属风险只降级关联，不改搜索地址。 */
export function targetConnectionPlan(shared: Value) {
  const input = shared.scope?.requested, target = shared.assets?.target, facts = Object.values<Value>(shared.facts ?? {})
  const relevant = facts.filter(item => ['portEvidence', 'pathEvidence', 'configuration-path'].includes(item.check))
  if (!relevant.some(item => item.check === 'configuration-path' && item.business_path?.complete !== true
    || item.check === 'portEvidence' && item.status_detail === 'NO_RECORD')) {
    return { ready: false as const, reason: '未见端口记录或已有路径的适用取证缺口。' }
  }
  if (!targetConnectionRead.phaseA || input?.protocol !== 'tcp') return { ready: false as const, reason: '本分支只适用于 TCP 业务访问。' }
  const explicitWindow = shared.scope?.time?.query_window
  const window = explicitWindow ?? shared.scope?.time?.initial_log_window
  const from = Date.parse(window?.from), to = Date.parse(window?.to)
  if (!(from < to)) return { ready: false as const, reason: '缺少有效的原故障窗，不推测时间。' }
  if (!isIP(input.source?.ip ?? '') || !isIP(input.target?.ip ?? '') || input.source.ip === input.target.ip || !port(input.port)
    || input.sourcePort !== undefined && !port(input.sourcePort)) return { ready: false as const, reason: '原方向、地址或端口未完整冻结，不搜索。' }
  const identities = facts.findLast(fact => fact.check === 'unique-endpoints')?.endpoint_identities
  const fromIdentity = identities?.source, toIdentity = identities?.target
  if (toIdentity?.status !== 'resolved' || toIdentity.selected?.assetId !== target?.assetId || target?.ip !== input.target.ip || !id(target?.assetId)
    || toIdentity.candidates?.length !== 1 || !['host', 'server'].includes(target.assetType) || toIdentity.secondary_address_conflicts?.length
    || !['resolved', 'not_found'].includes(fromIdentity?.status) || fromIdentity.status === 'not_found' && input.source.assetId !== undefined
    || fromIdentity.status === 'resolved' && !uniqueResolvedSource(fromIdentity, input.source)) {
    return { ready: false as const, reason: '实际后端或原源地址归属未唯一核实；可能是同 IP 不同设备，不按 IP 猜测设备。' }
  }
  const addresses = Array.isArray(target.ips) ? target.ips.filter((row: Value) => row.ip === input.target.ip) : []
  const targetMac = addresses.length === 1 && addresses[0].ipType === 'business' ? mac(addresses[0].mac) : ''
  if (!targetMac) return { ready: false as const, reason: '目标缺少唯一原业务地址与网卡 MAC 的资产记录；未按同 IP 代替观察设备。' }
  if (facts.some(item => item.check === targetConnectionCheck && item.target_connection?.association === 'BOUND_OBSERVATION')) {
    return { ready: false as const, reason: '本次已取得已核目标连接观察。' }
  }
  const candidate = !explicitWindow || fromIdentity.status === 'not_found' || fromIdentity.secondary_address_conflicts?.length
    || relevant.some(item => item.translated === true || item.translation_unresolved === true)
    || target.addressIdentity?.state && target.addressIdentity.state !== 'CONSISTENT'
    || Array.isArray(target.wazuhIpConflicts) && target.wazuhIpConflicts.length > 0
  const filters = {
    'ocsf.device.ip': [input.target.ip],
    'ocsf.src_endpoint.ip': [input.source.ip],
    'ocsf.dst_endpoint.ip': [input.target.ip],
    'ocsf.dst_endpoint.port': [String(input.port)],
    'ocsf.connection_info.protocol_name': ['tcp'],
    ...(input.sourcePort === undefined ? {} : { 'ocsf.src_endpoint.port': [String(input.sourcePort)] }),
  }
  return { ready: true as const, input, target, targetMac, candidate: Boolean(candidate), window, from, to,
    args: { body: { from, to, classUid: tcpClass, filters, size: targetConnectionRead.size } } }
}

type Plan = Extract<ReturnType<typeof targetConnectionPlan>, { ready: true }>

export function targetSourceRef(payload: unknown, assetId: number) {
  if (!Array.isArray(payload) || payload.some(item => !object(item) || item.assetId !== assetId)) return null
  const sources = payload.filter(item => item.source === 'edr_agent')
  const refs = [...new Set(sources.map(item => item.sourceRef))]
  return refs.length === 1 && code(refs[0]) ? refs[0] : null
}

function readOriginal(o: Value): Value | null {
  if (typeof o.raw_data !== 'string' || o.raw_data.length > 128_000) return null
  try { return JSON.parse(o.raw_data) } catch { return null }
}

/** 不在新回执中传播服务端游标或任意原始日志文本；保留原文中的判断字段和事件索引/ID。 */
export function targetConnectionReceipt(reply: Value) {
  const page = reply.data
  if (!object(page)) return { code: reply.code, msg: reply.msg, data_shape: 'INVALID' }
  return { code: reply.code, msg: reply.msg, data: { complete: page.complete, cursor_present: typeof page.cursor === 'string' && !!page.cursor,
    ...(Array.isArray(page.observations) ? { observations: page.observations.slice(0, targetConnectionRead.size).map((r: Value) => {
      const s = r?.source, o = s?.ocsf, original = object(o) ? readOriginal(o) : null, win = original?.data?.win, w = win?.eventdata, system = win?.system
      return { id: r?.id, index: r?.index, source: { source_key: s?.source_key, source_asset_id: s?.source_asset_id, time: s?.time,
        ocsf: { class_uid: o?.class_uid, activity_id: o?.activity_id, time: o?.time,
          device: { ip: o?.device?.ip, hostname: o?.device?.hostname }, src_endpoint: { ip: o?.src_endpoint?.ip, port: o?.src_endpoint?.port },
          dst_endpoint: { ip: o?.dst_endpoint?.ip, port: o?.dst_endpoint?.port },
          connection_info: { protocol_name: o?.connection_info?.protocol_name, direction_id: o?.connection_info?.direction_id },
          metadata: { event_code: o?.metadata?.event_code, log_name: o?.metadata?.log_name, original_time: o?.metadata?.original_time, product: { name: o?.metadata?.product?.name } },
          unmapped: { wazuh: { agent_id: o?.unmapped?.wazuh?.agent_id } },
          actor: { process: { name: o?.actor?.process?.name, pid: o?.actor?.process?.pid, uid: o?.actor?.process?.uid } } },
        original: !original ? null : { agent: { id: original.agent?.id, name: original.agent?.name, ip: original.agent?.ip },
          system: { systemTime: system?.systemTime, eventID: system?.eventID, channel: system?.channel, providerName: system?.providerName },
          eventdata: { utcTime: w?.utcTime, sourceIp: w?.sourceIp, sourcePort: w?.sourcePort, destinationIp: w?.destinationIp,
            destinationPort: w?.destinationPort, protocol: w?.protocol, initiated: w?.initiated, processId: w?.processId, processGuid: w?.processGuid } } } }
    }) } : {}), returned: Array.isArray(page.observations) ? page.observations.length : null } }
}

function inspect(row: Value, plan: Plan) {
  const { input, from, to } = plan
  const s = row?.source, o = s?.ocsf
  if (!code(row?.index) || !code(row?.id) || !object(o) || s.source_key !== 'wazuh_log' || o.class_uid !== tcpClass || o.activity_id !== 1
    || o.metadata?.product?.name !== 'Sysmon' || o.metadata?.event_code !== '3' || o.metadata?.log_name !== sysmonChannel) return { reason: 'EVENT_TYPE' }
  if (o.device?.ip !== input.target.ip || o.src_endpoint?.ip !== input.source.ip || o.dst_endpoint?.ip !== input.target.ip
    || o.dst_endpoint?.port !== input.port || o.connection_info?.protocol_name !== 'tcp' || !port(o.src_endpoint?.port)
    || input.sourcePort !== undefined && o.src_endpoint.port !== input.sourcePort) return { reason: 'TUPLE' }
  const original = readOriginal(o), win = original?.data?.win, w = win?.eventdata, system = win?.system
  if (o.connection_info.direction_id !== 1 || ![false, 'false'].includes(w?.initiated)) return { reason: 'DIRECTION' }
  if (system?.eventID !== '3' || system?.channel !== sysmonChannel || system?.providerName !== 'Microsoft-Windows-Sysmon'
    || w.sourceIp !== input.source.ip || w.destinationIp !== input.target.ip || w.destinationPort !== String(input.port)
    || w.sourcePort !== String(o.src_endpoint.port) || w.protocol !== 'tcp') return { reason: 'ORIGINAL_EVENT' }
  // Sysmon 的 utcTime 字段明确为 UTC；不猜无时区的 syslog、服务器本地时间或入库时间。
  const eventTime = typeof w.utcTime === 'string' && /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/.test(w.utcTime)
    ? w.utcTime.replace(' ', 'T') + 'Z' : ''
  const eventMs = fromIso(eventTime), recordedMs = fromIso(o.metadata.original_time)
  if (!(eventMs >= from && eventMs <= to && recordedMs >= from && recordedMs <= to) || new Date(eventMs).toISOString() !== eventTime
    || recordedMs !== fromIso(system.systemTime) || o.time !== recordedMs || s.time !== recordedMs) return { reason: 'TIME' }
  const agentId = o.unmapped?.wazuh?.agent_id, sourceAssetId = s.source_asset_id, hostname = o.device.hostname
  if (!id(sourceAssetId) || !code(agentId) || !hostName(hostname) || original?.agent?.id !== agentId
    || original.agent.ip !== input.target.ip || original.agent.name !== hostname) return { reason: 'SOURCE' }
  const process = o.actor?.process
  if (typeof process?.name !== 'string' || !/^[\p{L}\p{N} ._()-]{1,96}$/u.test(process.name) || !id(process.pid)
    || typeof process.uid !== 'string' || !/^\{[a-f0-9-]{36}\}$/i.test(process.uid) || String(process.pid) !== w.processId
    || process.uid !== w.processGuid || typeof w.image !== 'string' || w.image.split(/[/\\]+/).at(-1)?.toLowerCase() !== process.name.toLowerCase()) return { reason: 'PROCESS' }
  return { observation: { index: row.index, id: row.id, observedAt: eventTime, socEventTime: o.metadata.original_time,
    sourceIp: input.source.ip, sourcePort: o.src_endpoint.port, targetIp: input.target.ip, port: input.port, protocol: 'tcp', direction: 'INBOUND',
    process: { name: process.name, pid: process.pid, uid: process.uid }, observer: { hostname, sourceAssetId, agentId },
    reportedSourcePortMatched: input.sourcePort === o.src_endpoint.port } }
}

export function targetConnectionPage(page: unknown, plan: Plan) {
  if (!object(page) || !Array.isArray(page.observations) || page.observations.length > targetConnectionRead.size
    || typeof page.complete !== 'boolean' || !(page.cursor === null || typeof page.cursor === 'string' && page.cursor.length > 0)
    || page.complete && page.cursor !== null) throw new Error('search_event_evidence 返回的 observations/complete/cursor 不符合已核单页合同')
  const rejected: { id: string | null; reason: string }[] = [], matches = new Map<string, NonNullable<ReturnType<typeof inspect>['observation']>>()
  for (const row of page.observations) {
    const checked = inspect(row, plan), o = checked.observation
    if (!o) { rejected.push({ id: code(row?.id) ? row.id : null, reason: checked.reason! }); continue }
    const key = `${o.index}:${o.id}`, previous = matches.get(key)
    if (previous && JSON.stringify(previous) !== JSON.stringify(o)) throw new Error('search_event_evidence 的同一 index+id 返回冲突内容')
    matches.set(key, o)
  }
  const observations = [...matches.values()].sort((a, b) => a.observedAt.localeCompare(b.observedAt) || a.id.localeCompare(b.id))
  const sources = new Set(observations.map(o => `${o.observer.sourceAssetId}:${o.observer.agentId}`))
  return { observations, uniqueSource: sources.size === 1 ? observations[0].observer : null, rejected,
    complete: page.complete, returned: page.observations.length }
}

export function targetIdentityMatches(payload: unknown, plan: Plan, sourceRef: string, hostname: string) {
  return object(payload) && payload.identityStatus === 'LINKED' && [plan.target.assetId, String(plan.target.assetId)].includes(payload.assetId)
    && payload.observation?.sourceRef === sourceRef && payload.observation.ip === plan.input.target.ip
    && mac(payload.observation.mac) === plan.targetMac && payload.observation.hostname === hostname
}
