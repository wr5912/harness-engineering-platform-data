import { normalizeDiagnosticAtoms } from '@harness-platform/security-operations/diagnostic-atoms.ts'
import { inFaultWindow } from './localized-findings.ts'

// 路由模型、接口记录与 ACL 配置是三种证据。这里从已有字段核对适用性，不以配置推断实际转发。
type Value = Record<string, any>
type Endpoint = { id: string; name: string; ip: string }
const label = (value: unknown) => typeof value === 'string' && value.trim().length <= 120 ? value.trim() : ''
const index = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= 2147483647
const vlan = (value: unknown) => index(value) && value < 4095
export const unusable = (p: Value) => !!p.error || p.success === false || p.collected === false || p.complete === false
  || p.truncated === true || p.cached === true || /FAILED|ERROR|UNAVAILABLE|NOT_COLLECTED|CONFLICT|PARTIAL|NOT_SUPPORTED|DENIED/i.test(label(p.status))
export const unbound = (row: Value) => row.binding_conflict || row.observation_conflict || row.candidate === true
  || label(row.scope).toLowerCase() === 'candidate' || row.active === false || row.standby === true
  || row.non_forwarding === true || /^(standby|backup)$/i.test(label(row.role))
  || row.natApplied === true || row.translation_unresolved || row.natCandidates?.length && row.natApplied !== false
const bound = (node: Endpoint, port: string, ifIndex: unknown) => ({
  id: node.id, name: node.name, ip: node.ip,
  ...(port && { interface: port }), ...(index(ifIndex) && { ifIndex }),
})

export function linkEndpoints(from: Endpoint, to: Endpoint, edge: Value | null) {
  const local = label(edge?.fromPort), peer = label(edge?.toPort), reported = label(edge?.interface)
  // 仅 source → target 一致且边的设备、接口与来源一致时，才将单侧接口编号绑定到设备。
  const conflict = !!edge && (unbound(edge)
    || [edge.source, edge.from].some(value => value != null && String(value) !== from.id)
    || [edge.target, edge.to].some(value => value != null && String(value) !== to.id)
    || edge.state != null && edge.status != null && label(edge.state).toUpperCase() !== label(edge.status).toUpperCase()
    || edge.ip != null && (!from.ip || edge.ip !== from.ip)
    || !!local && !!reported && local !== reported
    || edge.direction != null && label(edge.direction).toLowerCase() !== 'forward')
  const accepted = conflict ? null : edge
  const explicitLocal = !!accepted && !!from.ip && accepted.ip === from.ip
  return {
    from: bound(from, accepted ? local || (explicitLocal ? reported : '') : '', accepted?.ifIndex),
    to: bound(to, accepted ? peer : '', accepted?.peerIfIndex),
    direction: 'forward' as const,
    ...(explicitLocal && { ip: from.ip, ...(index(accepted?.ifIndex) && { ifIndex: accepted.ifIndex }) }),
    ...(vlan(accepted?.vlan) && { vlan: accepted?.vlan }),
    ...(accepted && reported && { interface: reported }),
    ...(conflict && { binding_conflict: true }),
  }
}

export function aclBinding(hop: Value | null, device: Endpoint, links: readonly Value[], scope: 'ordered' | 'candidate') {
  const metadata = {
    ...(hop && (label(hop.acl) || index(hop.acl)) && { acl: hop.acl }),
    ...(label(hop?.interface) && { interface: label(hop?.interface) }),
    ...(label(hop?.direction) && { direction: label(hop?.direction).toLowerCase() }),
    ...(vlan(hop?.vlan) && { vlan: hop?.vlan }),
    ...(typeof hop?.applied === 'boolean' && { applied: hop.applied }),
    ...(label(hop?.usage) && { usage: label(hop?.usage).toLowerCase() }),
  }
  const scoped = !!hop && ['acl','interface','direction','vlan','applied','usage'].some(key => Object.hasOwn(hop, key))
  const { direction, usage, applied } = metadata
  const side = direction === 'in' ? 'to' : direction === 'out' ? 'from' : null
  const candidates = side ? links.filter(link => link.direction === 'forward' && link[side]?.id === device.id && !unbound(link)) : []
  const link = candidates.length === 1 ? candidates[0] : null
  const iface = side && link?.[side]?.interface
  const excluded = applied === false || ['qos', 'classification'].includes(usage ?? '')
    || !!hop && !!unbound(hop) || !!hop && hop.ifIndex != null && (!side || hop.ifIndex !== link?.[side]?.ifIndex)
    || !!iface && !!metadata.interface && iface !== metadata.interface
    || link?.vlan != null && metadata.vlan != null && metadata.vlan !== link.vlan
  const matched = scope === 'ordered' && !excluded && metadata.acl != null && !!iface && iface === metadata.interface
    && usage === 'packet-filter' && applied === true && (hop?.vlan == null || metadata.vlan != null && metadata.vlan === link?.vlan)
  const applicability = excluded ? 'excluded' : matched ? 'matched' : 'unknown'
  // 老版只提供逐设备 verdict，仍作配置线索。带 ACL 字段时不可丢弃冲突字段降级为旧合同。
  return { metadata: { ...metadata, scope, applicability }, usable: scope === 'ordered' && (!scoped || matched) }
}

// 可选 evidence.items 采用平台诊断原子合同，不把普通拓扑字段当成实时设备状态。
const interfaceFields = new Map([
  ['interface-admin-state', ['enabled', 'disabled']], ['interface-carrier', ['up', 'down']],
  ['vlan-forwarding', ['blocked', 'allowed']], ['stp-state', ['blocking', 'forwarding']],
  ['aggregation-role', ['standby', 'active']],
])
export function deviceRecords(payload: Value, input: Value, receipt: Value | undefined, id: string) {
  const raw = payload.evidence?.items ?? payload.items
  const asset = /^(?:asset:)?([1-9]\d*)$/u.exec(id)
  if (!receipt || !Array.isArray(raw) || !asset || !Number.isSafeInteger(Number(asset[1]))
    || unusable(payload) || unusable(payload.evidence ?? {})) return []
  const records: Value[] = normalizeDiagnosticAtoms(payload, {
    objectId: 'asset:' + asset[1], sourceId: receipt.serverId, receiptId: receipt.id,
  })
  return records.filter(item => inFaultWindow(item.observed_at, input, receipt.finished_at)).flatMap(item => {
    const row = raw[Number(item.id.split(':').at(-1))]
    if (unusable(row) || unbound(row) || row.assetId != null && String(row.assetId) !== asset[1]) return []
    return [{ item, raw: row }]
  })
}

// 同一条有序边的两端需各自观测到断开。查询落在同一天并不保证两次故障同时发生。
function assessSegment(link: Value) {
  if (link.observation_conflict) return
  const from: Value[] = link.from.observations ?? [], to: Value[] = link.to.observations ?? []
  const protection = [...from, ...to].find(row => row.value === 'standby' || row.value === 'blocking')
  if (protection) {
    link.reported_status = link.status
    link.non_forwarding = true
    link.status = 'unknown'
    link.message = protection.value === 'standby'
      ? '该接口是备用口，仅凭它的状态无法判断业务是否中断。'
      : '生成树正在阻止该接口转发，需核对实际承载业务的接口。'
    return
  }
  if (link.status !== 'unknown' || link.from.id.replace(/^asset:/u, '') === link.to.id.replace(/^asset:/u, '')) return
  const carrier = (rows: Value[]) => rows.filter(row => row.predicate === 'interface-carrier')
  const left = carrier(from), right = carrier(to)
  if (!left.length || !right.length || [...left, ...right].some(row => row.value !== 'down')) return
  for (const a of left) {
    const b = right.find(row => row.evidence_id !== a.evidence_id && Date.parse(row.observed_at) === Date.parse(a.observed_at))
    if (!b) continue
    link.reported_status = link.status
    link.status = 'abnormal'
    link.observed_at = a.observed_at
    link.evidence_ids = [a.evidence_id, b.evidence_id]
    link.message = '这段连接两端的接口同时报告断开，需检查两侧接口和连接线。'
    return
  }
}

export function bindInterfaceRecords(links: Value[], payload: Value, input: Value, receipt: Value | undefined) {
  for (const link of links) {
    if (link.binding_conflict) continue
    for (const side of ['from', 'to']) {
      const endpoint = link[side]
      if (!endpoint.interface) continue
      const observations = deviceRecords(payload, input, receipt, endpoint.id).flatMap(({ item, raw }) => {
        if (!interfaceFields.get(item.predicate)?.includes(item.value) || raw.interfaceName !== endpoint.interface
          || raw.ip != null && raw.ip !== endpoint.ip
          || raw.direction != null && raw.direction !== (side === 'from' ? 'out' : 'in')
          || raw.ifIndex != null && raw.ifIndex !== endpoint.ifIndex || raw.vlan != null && raw.vlan !== link.vlan
          || ['vlan-forwarding', 'stp-state'].includes(item.predicate) && !vlan(raw.vlan)) return []
        return [{ predicate: item.predicate, value: item.value, evidence_id: item.id, observed_at: item.observed_at,
          source_id: item.source_id, interface_name: raw.interfaceName,
          ...(index(raw.ifIndex) && { if_index: raw.ifIndex }), ...(vlan(raw.vlan) && { vlan: raw.vlan }) }]
      })
      if (!observations.length) continue
      endpoint.observations = observations
      const inconsistent = observations.some(item => item.predicate === 'interface-carrier'
        && (link.status === 'normal' && item.value === 'down' || link.status === 'abnormal' && item.value === 'up')
        || observations.some(other => other.predicate === item.predicate && other.observed_at === item.observed_at && other.value !== item.value))
      if (inconsistent) {
        link.reported_status ??= link.status
        link.status = 'unknown'
        link.message = '接口记录与链路状态不一致，请核对两侧接口和发生时间。'
        link.observation_conflict = true
      }
    }
    assessSegment(link)
  }
}

export function logSetting(payload: Value, input: Value, receipt: Value | undefined, id: string, rule: Value) {
  if (!rule.ruleId || !rule.acl || !rule.interface || !rule.direction) return
  const records = deviceRecords(payload, input, receipt, id).filter(({ item, raw }) => item.predicate === 'policy-logging'
    && typeof item.value === 'boolean' && raw.ruleId === rule.ruleId && raw.acl === rule.acl
    && raw.direction === rule.direction && raw.interfaceName === rule.interface && raw.vlan === rule.vlan)
  if (!records.length || new Set(records.map(({ item }) => item.value)).size !== 1) return
  const {item} = records[0]
  return { enabled: item.value, source: 'SOC', observed_at: item.observed_at, evidence_id: item.id }
}
