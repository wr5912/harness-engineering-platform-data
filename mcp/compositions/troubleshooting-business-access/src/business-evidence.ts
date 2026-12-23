// 只投影本次已读到的 SOC 结果；不发现能力、不发请求、不生成观测时间。
import { isIP } from 'node:net'
import { inFaultWindow, serviceObservation } from './localized-findings.ts'
import { aclBinding, bindInterfaceRecords, linkEndpoints, logSetting, unbound, unusable } from './link-evidence.ts'
import { targetConnectionCheck } from './target-connection.ts'
type Value = Record<string, any>
type Side = 'source' | 'target'
type Device = { id: string; name: string; ip: string; interface?: string }
type Gap = { reason: string; status?: string }
const SOC_LATEST = 'SOC_LATEST' as const
const object = (v: unknown): v is Value => v !== null && typeof v === 'object' && !Array.isArray(v)
const records = (v: unknown): Value[] => Array.isArray(v) ? v.filter(object) : []
const text = (v: unknown) => typeof v === 'string' ? v.trim() : ''
const enumOf = (v: unknown) => text(v).toUpperCase()
const timed = (v: unknown): v is string => typeof v === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(v) && Number.isFinite(Date.parse(v))
export const socLocalTime = (v: unknown): v is string => typeof v === 'string'
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(v) && Number.isFinite(Date.parse(`${v}Z`))
const pairId = (input: Value) => `pair:${input.source.ip}->${input.target.ip}`
const endpointLabel = (ip: string, port: number, protocol: string) => `${ip.includes(':') ? `[${ip}]` : ip}:${port}/${protocol.toUpperCase()}`
const service = (input: Value) => endpointLabel(input.target.ip, input.port, input.protocol)
const deviceLabel = (node: Device) => `${node.name || node.id}${node.ip ? `（${node.ip}）` : ''}`
const gap = (reason: string): Gap => ({ reason })
const echo = (v: Value, names: string[], expected: unknown) => names.every(name => v[name] === undefined ||
  (typeof v[name] === 'string' || typeof v[name] === 'number') && expected !== undefined && String(v[name]).toLowerCase() === String(expected).toLowerCase())
const connectionMatches = (v: Value, input: Value) => echo(v, ['srcIp', 'sourceIp'], input.source.ip) && echo(v, ['dstIp', 'targetIp'], input.target.ip)
  && echo(v, ['port', 'dstPort'], input.port) && echo(v, ['protocol'], input.protocol)
const sourcePortMatches = (v: Value, input: Value) => input.sourcePort === undefined || echo(v, ['sourcePort', 'srcPort'], input.sourcePort)
const exactDiagnosis = (v: Value, input: Value) => v.sourceIp === input.source.ip && v.targetIp === input.target.ip && v.port === input.port
  && enumOf(v.protocol) === enumOf(input.protocol) && connectionMatches(v, input) && sourcePortMatches(v, input)
const latestAtom = (id: string, objectId: string, predicate: string, value: unknown) => ({
  id, object_id: objectId, predicate, value, observed_at: null, observation_mode: SOC_LATEST,
  applicability: 'applicable', result: 'observed', provenance_verified: true,
})
const onlineValue = (value: unknown) => value === true || ['ONLINE', '在线'].includes(enumOf(value)) ? true
  : value === false || ['OFFLINE', '离线'].includes(enumOf(value)) ? false : null

function currentProbe(signal: Value, evidence: Value) {
  if (signal.source !== 'PROBE_OR_COLLECTION_CONFIRMATION' || signal.validity !== 'CURRENT') return false
  const outcome = text(signal.outcome).toLowerCase()
  if (outcome !== 'reachable' && outcome !== 'unreachable' || signal.supportsOnline !== (outcome === 'reachable')) return false
  const clock = [signal.observedAt, evidence.evaluatedAt, signal.validUntil]
  // Z is only an ordering aid for three values on the same SOC clock. Keep the original timestamps.
  const values = evidence.timeBasis === 'DATABASE_LOCAL' && clock.every(socLocalTime)
    ? clock.map(value => Date.parse(`${value}Z`)) : clock.map(value => timed(value) ? Date.parse(value) : NaN)
  const [observed, evaluated, validUntil] = values
  return observed <= evaluated && evaluated < validUntil
}

export function latestState(which: Side, current: unknown, asset: Value) {
  const p = object(current) ? current : {}, evidence = object(p.stateEvidence) ? p.stateEvidence : null
  const bound = p.assetId === asset.assetId && p.ip === asset.ip && Number.isSafeInteger(asset.assetId) && !!text(asset.ip)
  const valid = bound && !unusable(p)
  const signals = bound ? records(evidence?.signals) : []
  const source_observations = signals.map(signal => ({ source: signal.source, observedAt: signal.observedAt, outcome: signal.outcome,
    validity: signal.validity, validUntil: signal.validUntil, supportsOnline: signal.supportsOnline }))
  const observedSignals = valid ? signals.filter(signal => signal.validity === 'VALID' && timed(signal.observedAt) && typeof signal.supportsOnline === 'boolean') : []
  const online = valid ? onlineValue(p.online) : null
  const evidenceOnline = onlineValue(evidence?.online)
  const currentProbes = valid && evidence ? signals.filter(signal => currentProbe(signal, evidence)) : []
  const probeConflict = new Set(currentProbes.map(signal => signal.supportsOnline)).size > 1
  const inconsistent = online !== null && evidenceOnline !== null && online !== evidenceOnline
    || online !== null && currentProbes.some(signal => signal.supportsOnline !== online)
    || online !== null && observedSignals.some(signal => signal.supportsOnline !== online)
    || new Set(observedSignals.map(signal => signal.supportsOnline)).size > 1 || probeConflict
  const hasCurrentProbe = online !== null && !inconsistent && currentProbes.some(signal => signal.supportsOnline === online)
  const label = which === 'source' ? '源端' : '目标'
  const gaps: Gap[] = []
  if (!bound) gaps.push(gap('SOC状态返回对象与已核资产不一致'))
  else if (!valid) gaps.push(gap('SOC状态结果失败或不完整，当前状态待核查'))
  else if (inconsistent) gaps.push(gap('SOC在线标签和可核状态记录不一致，需核对各记录的适用时间与来源'))
  else if (online === null) gaps.push(gap('SOC未返回明确在线状态'))
  if (valid && online !== null && !observedSignals.length && !hasCurrentProbe) gaps.push(gap('SOC在线/离线标签仅为已有记录；缺少可核的当前状态信号，不能确认设备响应或访问根因'))
  const atoms: Value[] = observedSignals.map((signal, index) => ({ ...latestAtom(`${which}-online-${index}`, `asset:${asset.assetId}`, `${which}-online`, signal.supportsOnline),
    cause_id: which === 'source' ? 'source-abnormal' : 'target-offline', observed_at: signal.observedAt }))
  if (online !== null && !inconsistent) atoms.push(latestAtom(`${which}-soc-latest`, `asset:${asset.assetId}`, `${which}-online`, online))
  if (hasCurrentProbe) atoms.push(latestAtom(`${which}-current-probe`, `asset:${asset.assetId}`, `${which}-online`, online))
  return { assetId: asset.assetId, ip: asset.ip, online: valid && !inconsistent ? p.online : null, onlineBasis: valid ? p.onlineBasis : null,
    assetType: (bound && p.assetType) || asset.assetType || null, os: (bound && (p.os ?? p.osType)) || asset.os || null,
    stateEvidence: bound ? evidence : null, observation_mode: SOC_LATEST, source_observations, atoms, gaps,
    conflicts: inconsistent ? [{ reason: gaps.find(entry => entry.reason.includes('不一致'))?.reason }] : [],
    message: `SOC最新记录：${label} ${asset.ip} ${inconsistent ? '状态记录不一致，待核查' : online === null ? '状态待核查' : online ? '在线' : '离线'}` }
}

export function portFacts(payload: unknown, input: Value, atoms: readonly Value[] = [], receipt?: Value) {
  const p = object(payload) ? payload : {}, state = enumOf(p.status)
  const matches = echo(p, ['ip'], input.target.ip) && (input.target.assetId === undefined || echo(p, ['assetId', 'targetAssetId'], input.target.assetId))
    && echo(p, ['port'], input.port) && echo(p, ['protocol'], input.protocol)
  const bound = matches && p.ip === input.target.ip && p.port !== undefined && p.protocol !== undefined
  const usable = object(payload) && matches && !unusable(p) && !unusable(p.evidence ?? {})
  const noRecord = usable && bound && state === 'NO_RECORD'
  // 在 NO_RECORD 或错对象回执中看到混入的原子也不判监听；原回执由调用方保留。
  const raw = p.evidence?.items ?? p.items
  const sameBackend = (atom: Value) => {
    const row = Array.isArray(raw) && raw[Number(atom.id.split(':').at(-1))]
    return !row || !unusable(row) && echo(row, ['assetId', 'targetAssetId'], input.target.assetId)
      && (row.objectId == null || row.objectId === pairId(input)
        || input.target.assetId != null && row.objectId === 'asset:' + input.target.assetId)
  }
  const checkedAtoms = bound && usable && !['NO_RECORD', 'CLOSED', 'OPEN'].includes(state) ? atoms.filter(atom => atom.object_id === pairId(input) && sameBackend(atom)
    && ['listener-state', 'service-state', 'service-exit-reason'].includes(atom.predicate) && atom.applicability === 'applicable'
    && atom.result === 'observed' && atom.provenance_verified === true && inFaultWindow(atom.observed_at, input, receipt?.finished_at)) : []
  const listenerAtoms = checkedAtoms.filter(atom => atom.predicate === 'listener-state')
  // 端口视图没有可核的本机采样来源时，扫描 CLOSED/OPEN 或聚合状态不能替代本机监听观察。
  const reported = bound && usable && state === 'LISTENING' ? 'listening' : null
  const disagreement = new Set([...listenerAtoms.map(atom => atom.value), ...(reported ? [reported] : [])]).size > 1
  const listener = disagreement ? null : reported ?? (listenerAtoms.length ? listenerAtoms[0].value : null)
  const latest = reported && !disagreement ? [latestAtom('target-latest-listener', pairId(input), 'listener-state', reported)] : []
  const serviceRecord = !disagreement && serviceObservation(input, checkedAtoms, raw)
  const subject = service(input)
  const message = noRecord ? `SOC暂无 ${subject} 端口记录，待核查监听状态`
    : listener === 'listening' || listener === 'not-listening' ? `SOC记录 ${subject} ${listener === 'listening' ? '已监听' : '未监听'}；不代表该业务连接状态`
      : `目标服务 ${subject} 的监听状态待核查`
  const gaps = [
    ...(!matches ? [gap('SOC端口记录与冻结的目标、协议或端口不匹配')] : []),
    ...(!object(payload) || unusable(p) ? [gap('SOC端口结果失败或不完整，不能当作无记录')] : []),
    ...(state === 'NO_RECORD' && !bound && matches ? [gap('SOC未回显完整端口对象，不能确认该目标无记录')] : []),
    ...(disagreement ? [gap('SOC监听记录不一致，需核对记录时间及来源')] : []),
    ...(!listener ? [gap(`待核查 ${subject} 的监听进程与服务状态`)] : []),
  ]
  return { observation_mode: SOC_LATEST, status_detail: noRecord ? 'NO_RECORD' : !bound || !usable || disagreement || state === 'NO_RECORD' ? 'UNKNOWN' : state || 'UNKNOWN',
    ...(serviceRecord && { service_observation: serviceRecord }),
    atoms: disagreement ? [] : [...checkedAtoms, ...latest], message, gaps }
}

// 精确项与目的项可能包含同一 JSON 记录；键序差异不应把一条记录计两次。
function jsonKey(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(jsonKey).join(',')}]`
  if (object(v)) return `{${Object.keys(v).sort().map(key => `${JSON.stringify(key)}:${jsonKey(v[key])}`).join(',')}}`
  return JSON.stringify(v) ?? 'undefined'
}

export function flowFacts(payload: unknown, input: Value, window?: Value) {
  const p = object(payload) ? payload : {}
  if (enumOf(p.status) !== 'AVAILABLE' || unusable(p) || !connectionMatches(p, input)
    || !Array.isArray(p.exact) || !Array.isArray(p.destination) || [...p.exact, ...p.destination].some(log => !object(log))) {
    return { observation_mode: SOC_LATEST, atoms: [], message: 'SOC 业务流量记录未完整取得',
      gaps: [gap('流量数据不可用、不完整或对象不匹配；不能当作零匹配，实际连接待核实')] }
  }
  const match = (log: Value) => log.srcIp === input.source.ip && log.dstIp === input.target.ip && log.dstPort !== undefined
    && log.protocol !== undefined && connectionMatches(log, input)
  // destination 允许其他源或服务；exact 若含错对象，不把不一致的上游响应伪装成完整空集。
  if (p.exact.some((log: Value) => !match(log))) return { observation_mode: SOC_LATEST, atoms: [], message: 'SOC精确流量列表与冻结连接不一致',
    gaps: [gap('精确流量命中项有缺字段或不匹配，不能确认这一查询窗的放行或阻断数量')] }
  const exact = [...p.exact, ...p.destination.filter(match)]
  const matched = [...new Map<string, Value>(exact.map(log => [jsonKey(log), log])).values()]
  let outside = 0, undated = 0
  const unique = !window ? matched : matched.filter(log => {
    const at = log.eventTimeMs
    if (!Number.isSafeInteger(at) || at <= 0) { undated++; return false }
    if (at < Date.parse(window.from) || at > Date.parse(window.to)) { outside++; return false }
    return true
  })
  const scope = window ? { observation_window: window, outside_window: outside, undated_count: undated } : {}
  if (!unique.length && undated) return { ...scope, observation_mode: SOC_LATEST, atoms: [],
    message: 'SOC 返回了同一连接的记录，但缺少可核对的发生时间，无法判断是否属于本次排查时段。',
    gaps: [gap('记录缺少发生时间，未计入本次放行或阻断数量')] }
  const passed = unique.filter(log => /^(PASS|PERMIT|ALLOW)$/.test(enumOf(log.action))).length
  const blocked = unique.filter(log => /^(BLOCK|DENY|DROP|REJECT)$/.test(enumOf(log.action))).length
  return { observation_mode: SOC_LATEST, atoms: [], ...scope, flow_summary: { count: unique.length, passed_count: passed, failed_count: blocked },
    message: unique.length ? `该业务流量记录 ${unique.length} 条：放行 ${passed} 条，阻断 ${blocked} 条` : 'SOC未查到该业务连接的流量记录',
    gaps: [...(passed + blocked < unique.length ? [gap(`${unique.length - passed - blocked}条匹配记录的动作未确认`)] : []),
      gap(unique.length ? '仅是SOC查询窗内该方向、目标服务的流量观察；不是故障会话或源端当前访问实测' : '精确流量记录为空不证明放行、阻断或该访问正常')] }
}

const validDeviceId = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z0-9_-]+$/.test(v)
const deviceId = (v: unknown) => validDeviceId(v) ? v : typeof v === 'number' && Number.isSafeInteger(v) && v > 0 ? String(v) : ''
const gapRecords = (v: unknown): Gap[] => Array.isArray(v) ? v.flatMap(entry => {
  const reason = text(typeof entry === 'string' ? entry : entry?.reason)
  return reason ? [{ reason }] : []
}) : []
const uniqueGaps = (entries: Gap[]) => [...new Map(entries.map(entry => [entry.reason, entry])).values()]

export function candidatePolicyFacts(payload: unknown, input?: Value) {
  const p = object(payload) ? payload : {}, same = !input || connectionMatches(p, input)
  const usable = object(payload) && same && Array.isArray(p.candidatePolicies) && !unusable(p)
  const related = usable ? records(p.candidatePolicies).filter(candidate => validDeviceId(candidate.deviceId)) : []
  const duplicate = related.length !== new Set(related.map(candidate => candidate.deviceId)).size
  const valid = usable && !duplicate && related.length === p.candidatePolicies.length
  const candidates = valid ? related : []
  const devices: Device[] = candidates.map(candidate => ({ id: candidate.deviceId, name: text(candidate.deviceName), ip: text(candidate.deviceIp) }))
  const checks = candidates.map((candidate, index) => {
    const config = object(candidate.configuration) ? candidate.configuration : {}, groups = records(config.aclGroups)
    const unreadable = Number.isSafeInteger(Number(config.unreadableCount)) && Number(config.unreadableCount) > 0 ? Number(config.unreadableCount) : 0
    const bound = !unusable(candidate) && !config.error && config.success !== false && config.collected !== false && echo(config, ['deviceId'], candidate.deviceId)
    const deny = bound && (enumOf(config.verdict) === 'DENY' || groups.some(group => !unusable(group) && enumOf(group.verdict) === 'DENY'))
    const permit = bound && (enumOf(config.verdict) === 'PERMIT' || groups.some(group => !unusable(group) && enumOf(group.verdict) === 'PERMIT'))
    const message = deny ? `已采集配置存在阻断策略${permit ? '及放行规则' : ''}，待确认该设备的路径关联及规则适用性`
      : permit ? `已采集配置包含放行规则${unreadable ? `；${unreadable}项规则未能解析` : ''}，待确认该设备的路径关联及规则适用性`
        : bound && enumOf(config.verdict) === 'NO_RULE' && !unreadable ? '候选配置未返回命中规则；默认动作与设备路径关联待核查' : '策略数据待核查'
    return { object: deviceLabel(devices[index]), deviceId: candidate.deviceId, status: 'unknown', message, scope: 'CANDIDATE_DEVICE', count: unreadable }
  })
  return { related_devices: devices, candidate_policy_checks: checks, atoms: [], observation_mode: SOC_LATEST,
    message: devices.length ? `已查询相关设备 ${devices.length} 台，经过顺序待路径确认` : 'SOC未取得可用的候选设备策略',
    gaps: uniqueGaps([...gapRecords(p.trafficEvidence?.gaps), ...gapRecords(p.gaps),
      gap(devices.length ? '候选配置及相关设备不证明实际经过顺序、规则生效或放行/阻断' : valid ? '无已返回候选设备策略，不证明无设备或无过滤' : '候选策略数据不可用、对象不明或不完整')]) }
}

const missingLinkStatus = '有序设备路径不等同于相邻接口链路状态，部分链路未核实'

export function pathFacts(payload: unknown, input: Value, receipt?: Value) {
  const p = object(payload) ? payload : {}, diagnosis = object(p.diagnosis) ? p.diagnosis : null
  const exact = diagnosis && exactDiagnosis(diagnosis, input)
  const same = connectionMatches(p, input) && sourcePortMatches(p, input) && (!diagnosis || exact)
  const route: unknown[] | null = Array.isArray(p.routeOnlyPath) ? p.routeOnlyPath : null
  const ids = (route ?? []).map(node => deviceId(object(node) ? node.deviceId ?? node.id : node))
  const failed = !object(payload) || unusable(p) || !!diagnosis && unusable(diagnosis)
  const nat = (value: Value) => value.natApplied === true || !!text(value.viaSrcIp) && value.viaSrcIp !== input.source.ip
    || !!text(value.viaDstIp) && value.viaDstIp !== input.target.ip
  const translated = same && (nat(p) || !!diagnosis && nat(diagnosis))
  const translation_unresolved = [p, diagnosis].some(row => row && (/nat_snapshot_pending|nat_publication_incomplete|vip_unresolved/i.test(String(row.reason ?? ''))
    || records(row.missingEvidence).some(item => item.evidenceType === 'nat_snapshot')
    || Array.isArray(row.natCandidates) && row.natCandidates.length > 0 && row.natApplied !== false))
  const gaps = same ? uniqueGaps([...gapRecords(diagnosis?.gaps), ...gapRecords(p.gaps)]) : []
  const metadata = [...records(p.nodes), ...records(p.devices), ...records(route)]
  const recordsById = (id: string) => metadata.filter(node => String(node.deviceId ?? node.id ?? node.assetId) === id)
  const addresses = (id: string) => new Set(recordsById(id).flatMap(node => [node.ip, node.deviceIp, node.managementIp].map(text).filter(Boolean)))
  const ips = [input.source.ip, ...ids.flatMap(id => [...addresses(id)]), input.target.ip]
  const identities = [...ids, ...[input.source, input.target].flatMap(end => end.assetId == null ? [] : [String(end.assetId)])]
  const identityConflict = new Set(ips).size !== ips.length || new Set(identities).size !== identities.length
    || ids.some(id => addresses(id).size > 1 || recordsById(id).some(node => unusable(node) || unbound(node)
      || node.assetId != null && /^\d+$/.test(id) && String(node.assetId) !== id))
  if (identityConflict) gaps.push(gap('路径设备身份、地址或承载状态不唯一，未绑定接口。'))
  const hasModelGaps = gaps.length > 0
  const complete = !failed && same && !unbound(p) && !(diagnosis && unbound(diagnosis)) && !translated && !translation_unresolved
    && !identityConflict && route !== null && ids.every(validDeviceId)
    && (ids.length > 0 || p.reason === 'l2_same_segment')
  const devices: Device[] = complete ? (ids as string[]).map(id => {
    const n = recordsById(id)[0] ?? {}
    return { id, name: text(n.name ?? n.deviceName ?? n.hostname), ip: [...addresses(id)][0] ?? '',
      ...(text(n.interface) ? { interface: text(n.interface) } : {}) }
  }) : []
  const nodes: Device[] = [{ id: `asset:${input.source.assetId ?? input.source.ip}`, ip: input.source.ip, name: '源端' }, ...devices,
    { id: `asset:${input.target.assetId ?? input.target.ip}`, ip: input.target.ip, name: '目标' }]
  const link_checks = complete ? nodes.slice(0, -1).map((from, index) => {
    const to = nodes[index + 1], matches = records(p.edges).filter(edge => String(edge.source ?? edge.from) === from.id && String(edge.target ?? edge.to) === to.id)
    const edge = matches.length === 1 && !unusable(matches[0]!) ? matches[0] : null
    const binding = linkEndpoints(from, to, edge)
    const state = binding.binding_conflict ? '' : enumOf(edge?.status ?? edge?.state)
    return { object: `${deviceLabel(from)} → ${deviceLabel(to)}`, status: state === 'UP' ? 'normal' : state === 'DOWN' ? 'abnormal' : 'unknown',
      message: state === 'UP' ? 'SOC记录接口链路正常' : state === 'DOWN' ? 'SOC记录接口链路异常' : 'SOC路由模型列经此段；接口链路状态待核查',
      ...binding, ...(matches.length > 1 && { binding_conflict: true }) }
  }) : []
  bindInterfaceRecords(link_checks, p, input, receipt)
  const model = diagnosis ?? p
  const reachable = !failed && same && (diagnosis ? diagnosis.portEvaluated === true : p.reachable === true) && enumOf(model.verdict) === 'REACHABLE'
    && model.reachable !== false
  const linkAbnormal = link_checks.some(check => check.status === 'abnormal')
  const modelNormal = reachable && complete && !hasModelGaps && !linkAbnormal
  const message = !same ? 'SOC返回路径与报障连接不一致，待核查' : translated ? '路径存在地址转换，待关联转换前后设备路径与策略'
    : translation_unresolved ? '地址转换记录不完整，不能直接认定实际经过的设备。'
    : gaps.length && !complete ? `SOC 路径判定缺少证据：${gaps.map(entry => entry.reason).join('；')}`
      : failed ? 'SOC路径数据不可用或不完整' : !complete ? 'SOC尚未返回完整设备路径，待核实实际首跳、经过设备及回程'
        : modelNormal ? 'SOC路由模型判定可达，不代表当前连接成功' : '已取得SOC有序设备路径，实际转发待核查'
  if (!complete && (!gaps.length || !same || translated)) gaps.push(gap(message))
  if (link_checks.some(check => check.status === 'unknown')) gaps.push(gap(missingLinkStatus))
  // 精确配置模型的拒绝只支持候选，不构造成生效判据；不从 reachable=false 推导拒绝。
  const deny = diagnosis && exact && !failed && !translated && !translation_unresolved && !identityConflict && diagnosis.portEvaluated === true && ['DENY', 'BLOCKED'].includes(enumOf(diagnosis.verdict))
  return { business_path: { complete, nodes, devices, status: modelNormal ? 'normal' : 'unknown', message }, link_checks, devices,
    translated: Boolean(translated), translation_unresolved, message, gaps,
    ...(translated && { translation_hint: {
      source: text(diagnosis?.viaSrcIp ?? p.viaSrcIp), target: text(diagnosis?.viaDstIp ?? p.viaDstIp),
    } }),
    atoms: deny ? [latestAtom('configuration-model-deny', pairId(input), 'path-verdict', 'DENY')] : [], observation_mode: SOC_LATEST }
}

// 设备顺序相同还不够。只接纳本次精确查询中可独立核实的整段，不把两次各自的半侧记录拼成断链。
function supplementLink(first: Value, second: Value) {
  if (first.binding_conflict || first.observation_conflict || first.non_forwarding || second.binding_conflict
    || first.direction !== second.direction || first.vlan != null && first.vlan !== second.vlan) return first
  for (const side of ['from', 'to']) {
    const a = first[side], b = second[side]
    if (!b.interface || a.interface && a.interface !== b.interface || a.ifIndex != null && a.ifIndex !== b.ifIndex) return first
  }
  if (second.observation_conflict || first.status !== 'unknown' && second.status !== 'unknown' && first.status !== second.status) {
    return { ...first, reported_status: first.status, status: 'unknown', observation_conflict: true,
      message: '两次查询的接口状态不一致，无法确认这段链路是否正常。' }
  }
  if (first.from.observations?.length || first.to.observations?.length) return first
  if (second.status === 'unknown' && !second.non_forwarding) return first
  if (first.status === second.status && !second.from.observations?.length && !second.to.observations?.length) return first
  return second
}

export function combinePathFacts(first: Value, second: Value, payload: unknown, input: Value) {
  const selected = first.translated || first.translation_unresolved ? first
    : second.translated || second.translation_unresolved || !first.business_path.complete && second.business_path.complete ? second : first
  const message = selected.business_path.complete || first.translated ? selected.message : second.message
  const result = { ...selected, business_path: { ...selected.business_path, message }, message,
    translated: first.translated || second.translated, translation_unresolved: first.translation_unresolved || second.translation_unresolved,
    atoms: [...first.atoms, ...second.atoms], gaps: uniqueGaps([...first.gaps, ...second.gaps]) }
  if (!first.business_path.complete || !second.business_path.complete || !object(payload) || !object(payload.diagnosis)
    || !exactDiagnosis(payload.diagnosis, input)
    || ![payload, payload.diagnosis].every(row => echo(row, ['sourcePort', 'srcPort'], input.sourcePort))) return result
  const prior: Device[] = first.business_path.nodes, next: Device[] = second.business_path.nodes
  if (![input.source, input.target].every(end => Number.isSafeInteger(end.assetId) && end.assetId > 0)
    || prior.length !== next.length || !prior.every((node, i) => node.id === next[i]?.id && isIP(node.ip) && node.ip === next[i]?.ip)
    || new Set(prior.map(n => n.ip)).size !== prior.length
    || new Set(prior.map(n => n.id.replace(/^asset:/u, ''))).size !== prior.length) {
    result.gaps.push(gap('两次查询未能核对到相同的设备和经过顺序，保留各自的接口记录。'))
    return result
  }
  const links = first.link_checks.map((link: Value, i: number) => supplementLink(link, second.link_checks[i]))
  if (links.every((link: Value, i: number) => link === first.link_checks[i])) return result
  if (links.every((link: Value) => link.status !== 'unknown')) result.gaps = result.gaps.filter(g => g.reason !== missingLinkStatus)
  if (links.some((link: Value) => link.status !== 'normal')) {
    result.business_path.status = 'unknown'
    result.message = result.business_path.message = '已核对两次查询的设备路径，逐段状态见链路记录。'
  }
  return { ...result, link_checks: links }
}

export function candidateNetworkPath(payload: unknown, input: Value) {
  if (!object(payload) || unusable(payload) || !connectionMatches(payload, input)
    || !object(payload.diagnosis) || !exactDiagnosis(payload.diagnosis, input) || unusable(payload.diagnosis)
    || !object(payload.networkPath)) return
  const network = payload.networkPath, labels = object(network.deviceLabels) ? network.deviceLabels : {}
  const graphRef = (value: unknown): value is string => typeof value === 'string' && /^[\w.:-]{1,96}$/u.test(value)
  const endpoint = (id: string) => ({ id, name: text(Object.hasOwn(labels, id) ? labels[id] : id).slice(0, 120) || id,
    ip: id === `asset:${input.source.assetId}` ? input.source.ip : id === `asset:${input.target.assetId}` ? input.target.ip : '' })
  let remaining = 64, truncated = false
  const devices = new Map<string, Device>()
  const firewallIds = new Set<string>()
  const excluded = new Set([input.source.assetId, input.target.assetId].filter(value => value != null).map(String))
  const candidates = records(network.candidates).flatMap(candidate => {
    const { complete, ...candidateStatus } = candidate
    if (unusable(candidateStatus)) return []
    const members = new Set<string>()
    let incomplete = false
    const sections = records(candidate.sections).flatMap(section => {
      const raw = records(section.steps)
      const steps = raw.flatMap(step => {
        if (!graphRef(step.from) || !graphRef(step.to) || step.from === step.to || !/^[A-Z_]{1,40}$/u.test(text(step.evidence))) {
          incomplete = true
          return []
        }
        if (!remaining) { truncated = true; incomplete = true; return [] }
        remaining--
        members.add(step.from); members.add(step.to)
        return [{ ...linkEndpoints(endpoint(step.from), endpoint(step.to), step), fromPort: text(step.fromPort).slice(0, 80),
          toPort: text(step.toPort).slice(0, 80), evidence: step.evidence }]
      })
      return steps.length ? [{ steps }] : []
    })
    if (!sections.length) return []
    const firewalls = new Set(Array.isArray(candidate.firewallVids) ? candidate.firewallVids : [])
    for (const ref of members) {
      // 图上明确的资产或原有防火墙引用才有 ACL 查询身份。不能把任意图顶点、端点或旁支当作中间设备。
      const asset = /^asset:([1-9]\d*)$/u.exec(ref)
      const id = asset ? asset[1] : firewalls.has(ref) ? deviceId(ref) : ''
      if (!id || excluded.has(id) || !firewalls.has(ref) && excluded.size !== 2) continue
      if (firewalls.has(ref)) firewallIds.add(id)
      devices.set(id, { ...endpoint(ref), id })
    }
    return [{ complete: complete === true && !incomplete, sections }]
  })
  if (!candidates.length) return
  const gaps = uniqueGaps([...gapRecords(network.gaps), ...records(network.candidates).flatMap(item => gapRecords(item.gaps)),
    ...(truncated ? [gap('候选路径分段较多，报告保留部分分段，原始回执可查')] : [])])
  return { candidates, devices: [...devices.values()], firewall_ids: [...firewallIds], gaps }
}

export function policyFacts(payload: unknown, devices: readonly Device[], input: Value, links: readonly Value[] = [],
  scope: 'ordered' | 'candidate' = 'ordered', receipt?: Value) {
  const p = object(payload) ? payload : {}, hops = records(p.hops)
  const ids = devices.map(device => device.id)
  const usable = object(payload) && !unusable(p) && connectionMatches(p, input) && sourcePortMatches(p, input) && Array.isArray(p.hops)
    && hops.length === p.hops.length && ids.every(validDeviceId) && new Set(ids).size === ids.length
    && hops.every(hop => ids.includes(deviceId(hop.deviceId)))
  const project = (device: Device, hop: Value | null) => {
    const verified = !!hop && connectionMatches(hop, input) && sourcePortMatches(hop, input) && !unusable(hop)
      && echo(hop, ['ip', 'deviceIp', 'managementIp'], device.ip) && echo(hop, ['assetId'], device.id)
    const verdict = verified ? enumOf(hop.verdict) : ''
    const binding = aclBinding(verified ? hop : null, device, links, scope)
    const permit = binding.usable && ['PERMIT', 'ALLOW', 'NO_TRANSIT_FILTER'].includes(verdict)
    const deny = binding.usable && ['DENY', 'BLOCK', 'DROP'].includes(verdict)
    const ruleId = verified ? hop.ruleId ?? null : null
    const message = binding.metadata.applicability === 'excluded' ? '规则未启用或与本方向的接口、用途、VLAN 不符，不能用来解释本次访问'
      : !binding.usable && ['DENY', 'BLOCK', 'DROP'].includes(verdict) ? '查到拒绝配置，仍需核对请求是否经过该设备、接口和过滤规则'
      : deny ? `已采集配置命中阻断策略${ruleId ? `（${ruleId}）` : ''}，实际生效待核查`
      : permit ? verdict === 'NO_TRANSIT_FILTER' ? '配置记录该设备无过境过滤' : '配置判定策略放行，实际连接待核查'
        : verdict === 'NO_RULE' ? '未命中阻断策略，默认动作待核查' : '该设备策略数据待核查'
    const setting = verified && logSetting(p, input, receipt, device.id, hop)
    return { object: deviceLabel(device), deviceId: device.id, ip: device.ip, name: device.name, ...binding.metadata,
      ...(setting && { log_check: setting }), status: permit ? 'normal' : deny ? 'abnormal' : 'unknown', verdict, message, ruleId }
  }
  const checks = devices.flatMap(device => {
    const matches = usable ? hops.filter(entry => deviceId(entry.deviceId) === device.id) : []
    if (matches.length <= 1) return [project(device, matches[0] ?? null)]
    // 一台设备可以在入口和出口分别过滤。若同一方向有多个判定，不猜规则顺序，也不丢掉其他设备的结果。
    if (matches.length === 2) {
      const sides = matches.map(hop => project(device, hop))
      if (sides.every(row => row.applicability === 'matched') && sides[0]!.direction !== sides[1]!.direction) {
        return sides.map(row => ({ ...row, object: row.object + ' ' + row.interface + (row.direction === 'in' ? ' 入方向' : ' 出方向') }))
      }
    }
    return [{ ...project(device, null), message: '这台设备返回多条策略，无法确定本次请求具体受哪条规则影响。' }]
  })
  const coverage = usable && devices.length > 0 && checks.every(check => check.status !== 'unknown')
  const verdict = checks.some(check => check.status === 'abnormal') ? 'DENY' : coverage ? 'ALLOW' : null
  return { policy_checks: checks, atoms: verdict ? [latestAtom('path-latest-policy', pairId(input), 'path-verdict', verdict)] : [],
    observation_mode: SOC_LATEST, gaps: [
      ...(!coverage && devices.length ? [gap('部分经过设备缺少可核策略或默认动作，不能把部分证据作为完整策略结论')] : []),
      ...(checks.some(check => check.status !== 'unknown') ? [gap('配置匹配不证明策略对故障会话实际生效')] : []),
    ] }
}

const sameRun = (report: Value, item: Value) => !!text(report.run_id) && item.run_id === report.run_id
  && (item.protocol === undefined || enumOf(item.protocol) === enumOf(report.input?.protocol))
  && (item.port === undefined || item.port === report.input?.port)
const savedItems = (report: Value) => records(report.items).filter(item => sameRun(report, item))
const observedItems = (report: Value) => savedItems(report).filter(item => item.execution_status === 'completed' && !unusable(item))
const usableFlow = (value: unknown): value is Value => object(value) && ['count', 'passed_count', 'failed_count'].every(key => Number.isSafeInteger(value[key]) && value[key] >= 0)
  && value.passed_count + value.failed_count <= value.count
const last = (items: Value[], match: (item: Value) => boolean) => items.findLast(match)
const savedPath = (item: Value) => item.check === 'configuration-path' && object(item.business_path)
  && (item.execution_status === 'completed' && !unusable(item)
    // 本结点后继策略回执失败，不抹去已成功读取的独立路径回执；仅用于事实展示。
    || item.execution_status === 'failed' && item.status === 'partial' && records(item.request_attempts).some(attempt =>
      attempt.name === 'get_reachability_path_by_ip' && attempt.status === 'completed' && attempt.response_received === true))

/** 报告顶层采用同 Run、已取得的投影；不累加可能相互重叠的日志窗。 */
export function selectBusinessEvidence(report: Value) {
  const observed = observedItems(report)
  const historical = last(observed, item => item.check === 'pathEvidence' && object(item.path_traffic))?.path_traffic ?? null
  const actual = historical?.flowSummary
  const path = last(savedItems(report), item => item.check === 'configuration-path' && object(item.candidate_path))
  return { business_path: last(savedItems(report), savedPath)?.business_path ?? null, candidate_path: path?.candidate_path ?? null, path_traffic: historical,
    flow_summary: actual?.exact > 0 ? { count: actual.exact, passed_count: actual.allowed, failed_count: actual.denied }
      : historical || report.input?.from || report.input?.to ? null
        : last(observed, item => item.check === 'policyEvidence' && usableFlow(item.flow_summary))?.flow_summary ?? null }
}

const observedAtom = (item: Value, objectId: string, predicate: string, read: (value: unknown) => boolean) => records(item.atoms).some(atom =>
  atom.object_id === objectId && atom.predicate === predicate && atom.result === 'observed' && atom.applicability === 'applicable'
  && atom.provenance_verified === true && (atom.observation_mode === SOC_LATEST || timed(atom.observed_at)) && read(atom.value))
const boundState = (report: Value, item: Value, side: Side, value: boolean) => {
  const endpoint = report.input?.[side], assetId = report.scope?.[side]?.assetId ?? endpoint?.assetId
  return item.check === `${side}-soc-state` && item.ip === endpoint?.ip && Number.isSafeInteger(assetId) && item.assetId === assetId
    && observedAtom(item, `asset:${assetId}`, `${side}-online`, v => v === value)
}
const hasAbnormal = (item: Value, key: string) => records(item[key]).some(check => check.status === 'abnormal')
const observedListener = (input: Value, item: Value, value: string) => item.check === 'portEvidence'
  && observedAtom(item, pairId(input), 'listener-state', v => v === value)
const hasPathBlock = (input: Value, item: Value) => item.check === 'configuration-path'
  && (item.business_path?.complete === true && hasAbnormal(item, 'policy_checks')
    || observedAtom(item, pairId(input), 'path-verdict', v => v === 'DENY' || v === 'BLOCKED'))

/** 只补足当前报告的候选，历史故障和新取证由各自的合同判断。 */
export function assessBusinessSupport(report: Value) {
  const causes = records(report.causes), input = report.input
  if (!input?.source || !input.target || report.scope?.time?.query_window || input.from || input.to) return causes
  const observed = observedItems(report)
  return causes.map(cause => {
    if (cause.status !== 'unknown') return cause
    let support: Value[] = [], reason = ''
    switch (cause.id) {
      case 'source-abnormal':
      case 'target-offline': {
        const side: Side = cause.id === 'source-abnormal' ? 'source' : 'target'
        const states = observed.filter(item => !records(item.conflicts).length && boundState(report, item, side, false))
        const probe = `${side}-current-probe`
        if (!input.faultStartedAt && !report.scope?.time?.fault_started_at && !states.length
          && observed.some(item => !records(item.conflicts).length && boundState(report, item, side, true)
          && records(item.atoms).some(atom => atom.id === probe && atom.value === true))) {
          return { ...cause, status: 'refuted', message: 'SOC 当前探测证据排除本轮设备离线；业务连接仍按独立证据判断。',
            refutation: { status: 'refuted', evidence_ids: [probe] }, refutation_evidence_ids: [probe] }
        }
        if (!observed.some(item => boundState(report, item, side, true))) support = states
        reason = support.some(item => records(item.atoms).some(atom => atom.id === probe && atom.value === false))
          ? 'SOC 当前有效探测确认地址不可达，SOC 判定设备离线；原客户端访问失败的原因仍需核实。'
          : 'SOC最新离线记录支持这一候选；未确认当前设备状态或该访问的因果关系。'
        break
      }
      case 'service-not-listening':
        if (!observed.some(item => observedListener(input, item, 'listening'))) support = observed.filter(item => observedListener(input, item, 'not-listening'))
        reason = 'SOC监听记录支持这一候选；仍需同对象的监听进程和服务状态确认。'
        break
      case 'policy-block':
        support = observed.filter(item => hasPathBlock(input, item))
        reason = '该连接的配置匹配存在拒绝线索；流量记录和配置模型均不证明故障会话实际命中。'
        break
      case 'link-abnormal':
        support = observed.filter(item => item.check === 'configuration-path' && item.business_path?.complete === true && hasAbnormal(item, 'link_checks'))
        reason = 'SOC记录路径段有链路异常；仍需核对的是实际经过接口及故障时链路。'
        break
    }
    const ids = [...new Set(support.map(item => text(item.id)).filter(Boolean))]
    if (!ids.length) return cause
    return { ...cause, status: 'supported', message: reason, support: { ...cause.support, status: 'supported', evidence_ids: ids }, support_evidence_ids: ids }
  })
}

/** 添加现场可读结论和只读建议，不将观察事实升格为因果确认。 */
export function enrichBusinessConclusion(report: Value, previous: Value) {
  const input = report.input
  if (!text(input?.source?.ip) || !text(input?.target?.ip) || !text(input?.protocol) || !Number.isSafeInteger(input?.port)) return previous
  const items = savedItems(report), observed = observedItems(report), causes = assessBusinessSupport(report)
  const path = last(items, item => savedPath(item) || item.check === 'configuration-path' && object(item.candidate_path))
  const targetRead = last(items, item => item.check === targetConnectionCheck)
  const targetObservations = records(targetRead?.target_connection?.observations)
  const { flow_summary: flows, path_traffic: traffic } = selectBusinessEvidence(report)
  const historicalFact = last(observed, item => item.check === 'pathEvidence' && item.path_traffic?.flowSummary?.exact > 0)
  const exactObservations = records(traffic?.observations).filter(event => event.match === 'EXACT' && text(event.observerIp))
  const observerIps = [...new Set(exactObservations.map(event => event.observerIp))]
  const location = observerIps.length === 1 ? `；仅确认到观察设备 ${observerIps[0]}` : ''
  const offline = (['source', 'target'] as const).filter(side => observed.some(item => boundState(report, item, side, false))
    && !observed.some(item => boundState(report, item, side, true))).map(side => side === 'source' ? '源端' : '目标')
  const listenerClosed = observed.some(item => observedListener(input, item, 'not-listening')) && !observed.some(item => observedListener(input, item, 'listening'))
  const listenerNoRecord = last(observed, item => item.check === 'portEvidence')?.status_detail === 'NO_RECORD'
  const observations = [
    ...(historicalFact ? [`${report.scope?.time?.initial_log_window ? '近期日志初查窗' : '明确历史查询窗'}内，SOC 已核日志 ${flows.count} 条（放行 ${flows.passed_count}、拒绝 ${flows.failed_count}）${location}；未证明报障会话失败或恢复`]
      : flows?.failed_count && flows?.passed_count ? ['SOC查询窗内同时有放行和阻断记录']
        : flows?.failed_count ? ['SOC查询窗内有阻断记录'] : flows?.passed_count ? ['SOC查询窗内有放行记录'] : []),
    ...(offline.length ? [`SOC最新记录${offline.join('、')}离线`] : []),
    ...(path && hasAbnormal(path, 'link_checks') ? ['SOC路径记录有链路异常'] : []),
    ...(path && hasPathBlock(input, path) ? ['SOC配置有策略阻断线索'] : []),
    ...(listenerClosed ? ['SOC记录目标端口未监听'] : listenerNoRecord ? ['SOC暂无目标端口记录'] : []),
    ...(targetRead && text(targetRead.message) ? [targetRead.message] : []),
  ]
  const root = object(previous.rootCause) ? previous.rootCause : { status: 'UNKNOWN(未知)', statusCode: 'UNKNOWN', title: '根因尚未确认' }
  const supported = causes.find(cause => cause.status === 'supported' && cause.id !== 'insufficient-evidence')
  const useSupport = supported && ['UNKNOWN', 'INSUFFICIENT_CAPABILITY'].includes(root.statusCode) && !causes.some(cause => ['confirmed', 'conflict'].includes(cause.status))
  const remaining = causes.filter(cause => !['refuted', 'confirmed'].includes(cause.status) && cause.id !== 'insufficient-evidence')
  const policySupport = causes.find(cause => cause.id === 'policy-block' && cause.status === 'supported')
  const denyLog = last(observed, item => item.check === 'path-event-detail' && item.event_detail?.ruleId && item.event_detail?.observerIp
    && Array.isArray(policySupport?.support_evidence_ids)
    && policySupport?.support_evidence_ids?.includes(item.id))
  const logSource = denyLog && records(denyLog.evidence_sources).find(source => source.name === 'get_event_by_id' && text(source.source_id))
  const note = logSource
    ? `设备 ${denyLog.event_detail.observerIp} 的规则 ${denyLog.event_detail.ruleId} 在故障窗内记录正向拒绝（来源：${logSource.source_id} / ${logSource.name}）；无同次原客户端失败回执，未确认根因。`
    : '已取得的SOC记录与候选支持仅为线索；实际连接及剩余候选仍需对应证据确认。'
  const rootCause = useSupport ? { ...root, statusCode: 'SUPPORTED', status: 'SUPPORTED(得到支持)', title: supported.title,
    supportingFacts: supported.support?.evidence_ids ?? supported.support_evidence_ids ?? [], note }
    : { ...root, ...(remaining.length && root.statusCode !== 'CONFIRMED' && root.statusCode !== 'CONFLICT' ? { note } : {}) }
  const currentStatus = rootCause.statusCode === 'CONFIRMED' ? previous.currentStatus
    : observations.length ? `${observations.join('；')}；当前连接待核实` : '尚未核实该连接是否失败'
  const partialFailures = structuredClone(previous.partialFailures)
  if (partialFailures && targetRead?.status_detail === 'NO_MATCH' && targetRead.execution_status === 'completed') {
    for (const key of ['noData', 'successNoMatch']) partialFailures[key] = [...new Set([...(partialFailures[key] ?? []), targetConnectionCheck])]
    partialFailures.inconclusive = records(partialFailures.inconclusive).filter(item => item.check !== targetConnectionCheck)
    partialFailures.unknownEvidence = (partialFailures.unknownEvidence ?? []).filter((check: string) => check !== targetConnectionCheck)
  }
  const projected = { ...previous, currentStatus, ...(useSupport ? { currentStatusCode: 'SUPPORTED' } : {}),
    ...(partialFailures ? { partialFailures } : {}), incidentSummary: `业务访问排查：${input.source.ip} 访问 ${service(input)}`, rootCause }
  const primary = previous.primaryRecommendation
  // 端点归属阻塞优先；若身份同事尚未覆盖，本函数也不从未执行的链路造首建议。
  const identityBlocked = report.identity_blocker?.kind === 'endpoint-identity-ambiguity'
    || ['source', 'target'].some(side => report.endpoint_identities?.[side]?.status === 'ambiguous')
  if (identityBlocked || primary?.recommendationId === 'endpoint-identity' || rootCause.statusCode === 'CONFIRMED') return projected

  const next: Value[] = []
  type EvidenceObjectKind = 'policy_checks' | 'candidate_policy_checks' | 'link_checks'
  const add = (title: string, owner: string, completionCriteria: string, evidence: Value[], evidenceObjects?: { factId: string; kind: EvidenceObjectKind; object: string }[]) => {
    next.push({ recommendationId: `R${next.length + 1}`, title, owner, completionCriteria,
      verificationMethod: '只读核对同一对象、来源与观测时间，不在本次执行变更或主动探测',
      authorization: '只读核查', category: '核查建议(只读)', state: 'PENDING', stateLabel: 'PENDING(待处理)',
      evidenceRefs: [...new Set(evidence.map(item => text(item.id)).filter(Boolean))],
      ...(evidenceObjects?.length ? { evidenceObjects } : {}) })
  }
  const objectRefs = (item: Value, kind: EvidenceObjectKind, rows: Value[]) => rows.map(row => ({ factId: text(item.id), kind, object: text(row.object) }))
  if (denyLog && logSource) add(`核对原客户端同次失败是否命中设备 ${denyLog.event_detail.observerIp} 的规则 ${denyLog.event_detail.ruleId}`,
    '客户端或网络设备维护人员', '只读关联原客户端同次失败回执与该设备的已核拒绝原文；没有对应回执则保留候选支持，不确认根因。', [denyLog])
  const currentTargetOffline = !report.scope?.time?.query_window && !input.from && !input.to
    && last(observed, item => boundState(report, item, 'target', false)
      && records(item.atoms).some(atom => atom.id === 'target-current-probe' && atom.value === false))
  if (currentTargetOffline) add(`核对目的设备 ${input.target.ip} 的运行状态及接入接口`, '目标主机或接入网络维护人员',
    '核对同一目标的设备运行状态和接入接口记录，区分设备自身故障与接入链路故障；再从原客户端复测这一条连接。', [currentTargetOffline])
  if (path) {
    const abnormal = records(path.link_checks).filter(check => check.status === 'abnormal' && text(check.object))
    if (abnormal.length) add(`优先核对链路 ${abnormal.map(check => check.object).join('、')}`, '网络维护人员',
      '核对故障时原连接是否经过这些接口，并核实相邻设备的接口和转发记录。', [path], objectRefs(path, 'link_checks', abnormal))
    else if (!path.business_path?.complete && path.candidate_path?.candidates?.length) add('核实源端首跳和中间三层转发链', '网络维护人员',
      '按已查到的候选接入关系核对首跳网关和实际去回程。有关联的 NAT 记录时继续核对转换前后的设备与接口。', [path])
  }
  const tcp = targetObservations.at(-1)
  if (tcp && targetRead) {
    const candidate = targetRead.target_connection.association === 'CANDIDATE'
    const process = tcp.process?.name
    const timestamp = tcp.observedAt
    add(`${candidate ? '先核后端与失败请求，再' : ''}核对 ${service(input)} ${process} 的应用访问与错误日志`, '原客户端与目标应用维护人员',
      `目标 ${service(input)} 的 ${process} 在 ${timestamp} 有观察（源端口 ${tcp.sourcePort} 为例）；请先提供原客户端失败时间、源端口、失败阶段和请求/会话 ID，${candidate ? '核对 NAT/VIP 对应的同一后端后，' : ''}再按同请求 ID 从已有应用访问/错误日志核查。该具体访问尚无已核的应用日志读取入口；不将 TCP 事件当成应用成功或失败。`, [targetRead])
  } else if (targetRead) {
    const window = targetRead.source_query_window ?? report.scope?.time?.query_window
    const attempt = records(targetRead.request_attempts).findLast(item => item.status === 'failed')
    const denied = [401, 403].includes(attempt?.http_status) || [401, 403, '401', '403', 'FORBIDDEN', 'UNAUTHORIZED'].includes(attempt?.error_code)
    if (targetRead.status_detail === 'READ_FAILED') add(`核对 ${service(input)} 的 SOC 目标侧读证据停点`, 'SOC 平台维护责任方',
      `${window?.from ?? '原窗口'} 至 ${window?.to ?? '原窗口'}；${targetRead.message}${denied ? '。仅核对现有授权，不换凭据、不重试。' : '。按原回执核对失败阶段，不扩窗。'}`, [targetRead])
    else if (['SOURCE_MISMATCH', 'BINDING_UNAVAILABLE'].includes(targetRead.status_detail)) add(`核清 ${service(input)} 的后端和观察设备绑定`, '资产与目标主机维护人员',
      `${window?.from ?? '原窗口'} 至 ${window?.to ?? '原窗口'}；${targetRead.message} 请核原资产、采集来源和网卡，不以同 IP 代替同设备。`, [targetRead])
    else add(`核对 ${service(input)} 的原客户端失败与同时间本机记录`, '原客户端与目标主机维护人员',
      `${window?.from ?? '原窗口'} 至 ${window?.to ?? '原窗口'}；${targetRead.message} 请提供原错误、源端口、失败阶段和同一后端当时保存的记录。`, [targetRead])
  } else if (historicalFact && flows.passed_count > 0 && flows.failed_count === 0 && observerIps.length === 1) {
    add(`核对目标 ${service(input)} 是否收到该连接或返回响应`, '目标主机或网络维护人员',
      '从目标既有日志核对原连接同次入站或回包；仅有防火墙放行不能证明目标收到或故障已恢复。', [historicalFact])
  }
  const pending = last(items, item => item.check === 'portEvidence' && item.execution_status !== 'not_executed')
  if (!tcp && pending && (!observedListener(input, pending, 'listening') || observedListener(input, pending, 'not-listening'))) {
    add(`核查目标服务 ${service(input)} 的监听进程与服务状态`, '目标主机系统管理员',
      '取得对应端口的监听进程、服务运行状态及主机防火墙的只读记录', [pending])
  }
  if (path) for (const check of records(path.policy_checks)) if (check.status !== 'normal' && text(check.object)) {
    add(`${check.status === 'abnormal' ? '核对可能的阻断策略' : '补齐策略数据'}：${check.object}`, '网络设备维护人员',
      '取得该设备对冻结连接的匹配规则、默认动作及同会话处理结果，或注明缺失范围', [path], objectRefs(path, 'policy_checks', [check]))
  }
  const related = last(observed, item => item.check === 'pathEvidence' && records(item.candidate_policy_checks).length > 0)
  const incomplete = records(related?.candidate_policy_checks).filter(check => check.count > 0 && text(check.object))
  if (incomplete.length && related) add(`核查未能解析的设备策略：${incomplete.map(check => check.object).join('、')}`, '网络设备维护人员',
    '补齐相应规则的解析结果，并核对其与实际业务路径的关系', [related], objectRefs(related, 'candidate_policy_checks', incomplete))
  const attemptedPath = last(items, item => item.check === 'configuration-path' && item.execution_status !== 'not_executed')
  const route = last(observed, item => item.check === 'routeEvidence')
  if (!tcp && attemptedPath && !path?.business_path?.complete && !path?.candidate_path) add(path?.translated
    ? `核对 ${input.source.ip} → ${input.target.ip} 的NAT映射及转换前后设备路径与策略`
    : `补齐 ${input.source.ip} → ${input.target.ip} 的实际首跳、设备与接口路径`, '网络维护人员',
    '按顺序核对实际经过的设备和相邻接口，并核实回程；有NAT时关联转换前后连接', route ? [attemptedPath, route] : [attemptedPath])
  else if (!tcp && path) {
    const unclear = records(path.link_checks).filter(check => check.status === 'unknown' && text(check.object))
    if (unclear.length) add('核查已列路径中的相邻设备接口与链路状态', '网络维护人员',
      '取得这些相邻接口各自带来源的链路状态，或注明缺失范围', [path], objectRefs(path, 'link_checks', unclear))
  }
  if (!next.length) return projected
  // 先修复已发生的 SOC 通道故障，而不是让业务侧误处置；其余具体建议仍保留。
  if (text(primary?.title) && primary.owner === 'SOC 平台维护责任方') next.unshift(primary)
  const used = new Set<string>()
  const prioritized = next.map((recommendation, index) => {
    let id = (index === 0 ? text(recommendation.recommendationId) : '') || `R${index + 1}`
    while (used.has(id)) id = `R${Number(id.slice(1)) + 1}`
    used.add(id)
    return id === recommendation.recommendationId ? recommendation : { ...recommendation, recommendationId: id }
  })
  return { ...projected, primaryRecommendation: prioritized[0], followupRecommendations: prioritized.slice(1),
    recommendationLifecycle: prioritized.map(item => ({ recommendationId: item.recommendationId, state: item.state, stateLabel: item.stateLabel })) }
}
