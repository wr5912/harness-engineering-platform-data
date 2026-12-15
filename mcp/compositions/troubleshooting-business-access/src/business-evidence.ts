// 只投影本次已读到的 SOC 结果；不发现能力、不发请求、不生成观测时间。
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
export const isZonedObservationTime = (v: unknown): v is string =>
  typeof v === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(v) && Number.isFinite(Date.parse(v))
export const socLocalTime = (v: unknown): v is string => typeof v === 'string'
  && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?$/u.test(v) && Number.isFinite(Date.parse(`${v}Z`))
const pairId = (input: Value) => `pair:${input.source.ip}->${input.target.ip}`
const endpointLabel = (ip: string, port: number, protocol: string) => `${ip.includes(':') ? `[${ip}]` : ip}:${port}/${protocol.toUpperCase()}`
const service = (input: Value) => endpointLabel(input.target.ip, input.port, input.protocol)
const deviceLabel = (node: Device) => `${node.name || node.id}${node.ip ? `（${node.ip}）` : ''}`
const gap = (reason: string): Gap => ({ reason })
const unusable = (p: Value) => !!p.error || p.success === false || p.collected === false || p.complete === false || p.truncated === true
  || /FAILED|ERROR|UNAVAILABLE|NOT_COLLECTED|CONFLICT|PARTIAL|NOT_SUPPORTED|DENIED/.test(enumOf(p.status))
const echo = (v: Value, names: string[], expected: unknown) => names.every(name => v[name] === undefined ||
  (typeof v[name] === 'string' || typeof v[name] === 'number') && expected !== undefined && String(v[name]).toLowerCase() === String(expected).toLowerCase())
const connectionMatches = (v: Value, input: Value) => echo(v, ['srcIp', 'sourceIp'], input.source.ip) && echo(v, ['dstIp', 'targetIp'], input.target.ip)
  && echo(v, ['port', 'dstPort'], input.port) && echo(v, ['protocol'], input.protocol)
const exactDiagnosis = (v: Value, input: Value) => v.sourceIp === input.source.ip && v.targetIp === input.target.ip && v.port === input.port
  && enumOf(v.protocol) === enumOf(input.protocol) && connectionMatches(v, input)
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
    ? clock.map(value => Date.parse(`${value}Z`)) : clock.map(value => isZonedObservationTime(value) ? Date.parse(value) : NaN)
  const [observed, evaluated, validUntil] = values
  return observed <= evaluated && evaluated < validUntil
}

function stateSignalDisagreement(online: boolean | null, evidenceOnline: boolean | null, signals: Value[], probes: Value[]) {
  const differsFromLabel = online !== null && (evidenceOnline !== null && online !== evidenceOnline
    || signals.some(signal => signal.supportsOnline !== online))
  return differsFromLabel || [signals, probes].some(group => new Set(group.map(signal => signal.supportsOnline)).size > 1)
}

function stateEvidenceGaps(bound: boolean, valid: boolean, inconsistent: boolean, online: boolean | null) {
  if (!bound) return [gap('SOC状态返回对象与已核资产不一致')]
  if (!valid) return [gap('SOC状态结果失败或不完整，当前状态待核查')]
  if (inconsistent) return [gap('SOC在线标签和可核状态记录不一致，需核对各记录的适用时间与来源')]
  if (online === null) return [gap('SOC未返回明确在线状态')]
  return []
}

function readStateEvidence(current: unknown, asset: Value) {
  const p = object(current) ? current : {}, evidence = object(p.stateEvidence) ? p.stateEvidence : null
  const bound = p.assetId === asset.assetId && p.ip === asset.ip && Number.isSafeInteger(asset.assetId) && !!text(asset.ip)
  const valid = bound && !unusable(p)
  const signals = bound ? records(evidence?.signals) : []
  return { p, evidence, bound, valid, signals }
}

function assessOnlineSignals({ p, evidence, valid, signals }: ReturnType<typeof readStateEvidence>) {
  if (!valid) return { online: null, observedSignals: [], inconsistent: false, hasCurrentProbe: false }
  const observedSignals = signals.filter(signal => signal.validity === 'VALID' && isZonedObservationTime(signal.observedAt) && typeof signal.supportsOnline === 'boolean')
  const online = onlineValue(p.online)
  const currentProbes = evidence ? signals.filter(signal => currentProbe(signal, evidence)) : []
  const inconsistent = stateSignalDisagreement(online, onlineValue(evidence?.online), observedSignals, currentProbes)
  const hasCurrentProbe = online !== null && !inconsistent && currentProbes.some(signal => signal.supportsOnline === online)
  return { online, observedSignals, inconsistent, hasCurrentProbe }
}

function describeOnlineState(which: Side, ip: string, online: boolean | null, inconsistent: boolean) {
  const subject = `SOC最新记录：${which === 'source' ? '源端' : '目标'} ${ip}`
  if (inconsistent) return `${subject} 状态记录不一致，待核查`
  if (online === null) return `${subject} 状态待核查`
  return `${subject} ${online ? '在线' : '离线'}`
}

export function latestState(which: Side, current: unknown, asset: Value) {
  const state = readStateEvidence(current, asset)
  const { p, evidence, bound, valid, signals } = state
  const { online, observedSignals, inconsistent, hasCurrentProbe } = assessOnlineSignals(state)
  const source_observations = signals.map(signal => ({ source: signal.source, observedAt: signal.observedAt, outcome: signal.outcome,
    validity: signal.validity, validUntil: signal.validUntil, supportsOnline: signal.supportsOnline }))
  const gaps = stateEvidenceGaps(bound, valid, inconsistent, online)
  if (online !== null && !observedSignals.length && !hasCurrentProbe) gaps.push(gap('SOC在线/离线标签仅为已有记录；缺少可核的当前状态信号，不能确认设备响应或访问根因'))
  const atoms: Value[] = observedSignals.map((signal, index) => ({ ...latestAtom(`${which}-online-${index}`, `asset:${asset.assetId}`, `${which}-online`, signal.supportsOnline),
    cause_id: which === 'source' ? 'source-abnormal' : 'target-offline', observed_at: signal.observedAt }))
  if (online !== null && !inconsistent) atoms.push(latestAtom(`${which}-soc-latest`, `asset:${asset.assetId}`, `${which}-online`, online))
  if (hasCurrentProbe) atoms.push(latestAtom(`${which}-current-probe`, `asset:${asset.assetId}`, `${which}-online`, online))
  return { assetId: asset.assetId, ip: asset.ip, online: valid && !inconsistent ? p.online : null, onlineBasis: valid ? p.onlineBasis : null,
    assetType: (bound && p.assetType) || asset.assetType || null, os: (bound && (p.os ?? p.osType)) || asset.os || null,
    stateEvidence: bound ? evidence : null, observation_mode: SOC_LATEST, source_observations, atoms, gaps,
    conflicts: inconsistent ? [{ reason: gaps.find(entry => entry.reason.includes('不一致'))?.reason }] : [],
    message: describeOnlineState(which, asset.ip, online, inconsistent) }
}

function portObservationMessage(subject: string, listener: unknown, noRecord: boolean) {
  if (noRecord) return `SOC暂无 ${subject} 端口记录，待核查监听状态`
  if (listener === 'listening') return `SOC记录 ${subject} 已监听；不代表该业务连接状态`
  if (listener === 'not-listening') return `SOC记录 ${subject} 未监听；不代表该业务连接状态`
  return `目标服务 ${subject} 的监听状态待核查`
}

function readPortEvidence(payload: unknown, input: Value) {
  const p = object(payload) ? payload : {}, state = enumOf(p.status)
  const matches = echo(p, ['ip'], input.target.ip) && (input.target.assetId === undefined || echo(p, ['assetId', 'targetAssetId'], input.target.assetId))
    && echo(p, ['port'], input.port) && echo(p, ['protocol'], input.protocol)
  const bound = matches && p.ip === input.target.ip && p.port !== undefined && p.protocol !== undefined
  const available = object(payload) && !unusable(p)
  return { state, matches, bound, available }
}

function verifiedListenerAtoms(atoms: readonly Value[], input: Value, usable: boolean, state: string) {
  // 只采用可核的本机监听证据。
  if (!usable || ['NO_RECORD', 'CLOSED', 'OPEN'].includes(state)) return []
  return atoms.filter(atom => atom.object_id === pairId(input) && ['listener-state', 'service-state'].includes(atom.predicate)
    && atom.applicability === 'applicable' && atom.result === 'observed' && atom.provenance_verified === true && isZonedObservationTime(atom.observed_at))
}

function portEvidenceGaps({ state, matches, bound, available }: ReturnType<typeof readPortEvidence>, subject: string, listener: unknown, disagreement: boolean) {
  return [
    ...(!matches ? [gap('SOC端口记录与冻结的目标、协议或端口不匹配')] : []),
    ...(!available ? [gap('SOC端口结果失败或不完整，不能当作无记录')] : []),
    ...(state === 'NO_RECORD' && !bound && matches ? [gap('SOC未回显完整端口对象，不能确认该目标无记录')] : []),
    ...(disagreement ? [gap('SOC监听记录不一致，需核对记录时间及来源')] : []),
    ...(!listener ? [gap(`待核查 ${subject} 的监听进程与服务状态`)] : []),
  ]
}

export function portFacts(payload: unknown, input: Value, atoms: readonly Value[] = []) {
  const evidence = readPortEvidence(payload, input)
  const { state, matches, bound, available } = evidence
  const usable = available && matches
  const noRecord = usable && bound && state === 'NO_RECORD'
  const checkedAtoms = verifiedListenerAtoms(atoms, input, usable, state)
  const listenerAtoms = checkedAtoms.filter(atom => atom.predicate === 'listener-state')
  // 端口视图没有可核的本机采样来源时，扫描 CLOSED/OPEN 或聚合状态不能替代本机监听观察。
  const reported = bound && usable && state === 'LISTENING' ? 'listening' : null
  const disagreement = new Set([...listenerAtoms.map(atom => atom.value), ...(reported ? [reported] : [])]).size > 1
  const listener = disagreement ? null : reported ?? listenerAtoms[0]?.value
  const latest = reported && !disagreement ? [latestAtom('target-latest-listener', pairId(input), 'listener-state', reported)] : []
  const subject = service(input)
  const statusDetail = bound && usable && !disagreement ? state : ''
  const message = portObservationMessage(subject, listener, noRecord)
  return { observation_mode: SOC_LATEST, status_detail: statusDetail || 'UNKNOWN',
    atoms: disagreement ? [] : [...checkedAtoms, ...latest], message, gaps: portEvidenceGaps(evidence, subject, listener, disagreement) }
}

// 精确项与目的项可能包含同一 JSON 记录；键序差异不应把一条记录计两次。
function jsonKey(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(jsonKey).join(',')}]`
  if (object(v)) return `{${Object.keys(v).sort().map(key => `${JSON.stringify(key)}:${jsonKey(v[key])}`).join(',')}}`
  return JSON.stringify(v) ?? 'undefined'
}

export function flowFacts(payload: unknown, input: Value) {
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
  const unique = [...new Map<string, Value>(exact.map(log => [jsonKey(log), log])).values()]
  const passed = unique.filter(log => /^(PASS|PERMIT|ALLOW)$/.test(enumOf(log.action))).length
  const blocked = unique.filter(log => /^(BLOCK|DENY|DROP|REJECT)$/.test(enumOf(log.action))).length
  return { observation_mode: SOC_LATEST, atoms: [], flow_summary: { count: unique.length, passed_count: passed, failed_count: blocked },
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

function describeCandidatePolicy(bound: boolean, verdict: string, deny: boolean, permit: boolean, unreadable: number) {
  if (deny) return `已采集配置存在阻断策略${permit ? '及放行规则' : ''}，待确认该设备的路径关联及规则适用性`
  if (permit) return `已采集配置包含放行规则${unreadable ? `；${unreadable}项规则未能解析` : ''}，待确认该设备的路径关联及规则适用性`
  if (bound && verdict === 'NO_RULE' && !unreadable) return '候选配置未返回命中规则；默认动作与设备路径关联待核查'
  return '策略数据待核查'
}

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
    const count = Number(config.unreadableCount)
    const unreadable = Number.isSafeInteger(count) && count > 0 ? count : 0
    const bound = !unusable(candidate) && !config.error && config.success !== false && config.collected !== false && echo(config, ['deviceId'], candidate.deviceId)
    const verdict = enumOf(config.verdict)
    const groupVerdicts = bound ? groups.filter(group => !unusable(group)).map(group => enumOf(group.verdict)) : []
    const deny = bound && (verdict === 'DENY' || groupVerdicts.includes('DENY'))
    const permit = bound && (verdict === 'PERMIT' || groupVerdicts.includes('PERMIT'))
    const message = describeCandidatePolicy(bound, verdict, deny, permit, unreadable)
    return { object: deviceLabel(devices[index]), deviceId: candidate.deviceId, status: 'unknown', message, scope: 'CANDIDATE_DEVICE', count: unreadable }
  })
  return { related_devices: devices, candidate_policy_checks: checks, atoms: [], observation_mode: SOC_LATEST,
    message: devices.length ? `已查询相关设备 ${devices.length} 台，经过顺序待路径确认` : 'SOC未取得可用的候选设备策略',
    gaps: uniqueGaps([...gapRecords(p.trafficEvidence?.gaps), ...gapRecords(p.gaps),
      gap(devices.length ? '候选配置及相关设备不证明实际经过顺序、规则生效或放行/阻断' : valid ? '无已返回候选设备策略，不证明无设备或无过滤' : '候选策略数据不可用、对象不明或不完整')]) }
}

function pathTranslation(p: Value, diagnosis: Value | null, input: Value, same: boolean) {
  const nat = (value: Value) => value.natApplied === true || !!text(value.viaSrcIp) && value.viaSrcIp !== input.source.ip
    || !!text(value.viaDstIp) && value.viaDstIp !== input.target.ip
  const translated = same && (nat(p) || !!diagnosis && nat(diagnosis))
  const unresolved = [p, diagnosis].some(row => row && (/nat_snapshot_pending|nat_publication_incomplete|vip_unresolved/i.test(String(row.reason ?? ''))
    || records(row.missingEvidence).some(item => item.evidenceType === 'nat_snapshot')
    || Array.isArray(row.natCandidates) && row.natCandidates.length > 0 && row.natApplied !== false))
  return { translated, unresolved }
}

function pathLinkChecks(nodes: Device[], edges: Value[]) {
  return nodes.slice(0, -1).map((from, index) => {
    const to = nodes[index + 1]
    const matches = edges.filter(edge => String(edge.source ?? edge.from) === from.id && String(edge.target ?? edge.to) === to.id)
    const edge = matches.length === 1 && !unusable(matches[0]!) ? matches[0] : null
    const state = enumOf(edge?.status ?? edge?.state)
    const status = state === 'UP' ? 'normal' : state === 'DOWN' ? 'abnormal' : 'unknown'
    const messages = { normal: 'SOC记录接口链路正常', abnormal: 'SOC记录接口链路异常', unknown: 'SOC路由模型列经此段；接口链路状态待核查' }
    const recordedInterface = text(edge?.interface)
    return { object: `${deviceLabel(from)} → ${deviceLabel(to)}`, status, message: messages[status],
      ...(recordedInterface ? { interface: recordedInterface } : {}) }
  })
}

function describePath({ same, translated, complete, failed, modelNormal, gaps }: {
  same: boolean; translated: boolean; complete: boolean; failed: boolean; modelNormal: boolean; gaps: Gap[]
}) {
  if (!same) return 'SOC返回路径与报障连接不一致，待核查'
  if (translated) return '路径存在地址转换，待关联转换前后设备路径与策略'
  if (gaps.length && !complete) return `SOC 路径判定缺少证据：${gaps.map(entry => entry.reason).join('；')}`
  if (failed) return 'SOC路径数据不可用或不完整'
  if (!complete) return 'SOC尚未返回完整设备路径，待核实实际首跳、经过设备及回程'
  return modelNormal ? 'SOC路由模型判定可达，不代表当前连接成功' : '已取得SOC有序设备路径，实际转发待核查'
}

function configurationPathVerdicts(model: Value, { valid, hasDiagnosis, exact, translated }: {
  valid: boolean; hasDiagnosis: boolean; exact: boolean; translated: boolean
}) {
  if (!valid) return { reachable: false, deny: false }
  const evaluated = hasDiagnosis ? model.portEvaluated === true : model.reachable === true
  const verdict = enumOf(model.verdict)
  return { reachable: evaluated && verdict === 'REACHABLE' && model.reachable !== false,
    deny: evaluated && exact && !translated && ['DENY', 'BLOCKED'].includes(verdict) }
}

function orderedPathDevices(ids: readonly string[], p: Value, route: unknown): Device[] {
  const metadata = [...records(p.nodes), ...records(p.devices), ...records(route)]
  return ids.map(id => {
    const n = metadata.find(node => String(node.deviceId ?? node.id ?? node.assetId) === id) ?? {}
    const recordedInterface = text(n.interface)
    return { id, name: text(n.name ?? n.deviceName ?? n.hostname), ip: text(n.ip ?? n.deviceIp ?? n.managementIp),
      ...(recordedInterface ? { interface: recordedInterface } : {}) }
  })
}

function readPathScope(payload: unknown, input: Value) {
  const p = object(payload) ? payload : {}, diagnosis = object(p.diagnosis) ? p.diagnosis : null
  const exact = !!diagnosis && exactDiagnosis(diagnosis, input)
  const same = connectionMatches(p, input) && (!diagnosis || exact)
  const failed = !object(payload) || unusable(p) || !!diagnosis && unusable(diagnosis)
  return { p, diagnosis, exact, same, failed }
}

export function pathFacts(payload: unknown, input: Value) {
  const { p, diagnosis, exact, same, failed } = readPathScope(payload, input)
  const route: unknown[] | null = Array.isArray(p.routeOnlyPath) ? p.routeOnlyPath : null
  const ids = (route ?? []).map(node => deviceId(object(node) ? node.deviceId ?? node.id : node))
  const { translated, unresolved: translation_unresolved } = pathTranslation(p, diagnosis, input, same)
  const gaps = same ? uniqueGaps([...gapRecords(diagnosis?.gaps), ...gapRecords(p.gaps)]) : []
  const hasModelGaps = gaps.length > 0
  const complete = !failed && same && !translated && route !== null && ids.every(validDeviceId) && new Set(ids).size === ids.length
    && (ids.length > 0 || p.reason === 'l2_same_segment')
  const devices = complete ? orderedPathDevices(ids as string[], p, route) : []
  const nodes: Device[] = [{ id: `asset:${input.source.assetId ?? input.source.ip}`, ip: input.source.ip, name: '源端' }, ...devices,
    { id: `asset:${input.target.assetId ?? input.target.ip}`, ip: input.target.ip, name: '目标' }]
  const link_checks = complete ? pathLinkChecks(nodes, records(p.edges)) : []
  const { reachable, deny } = configurationPathVerdicts(diagnosis ?? p, { valid: same && !failed, hasDiagnosis: !!diagnosis, exact, translated })
  const linkAbnormal = link_checks.some(check => check.status === 'abnormal')
  const modelNormal = reachable && complete && !hasModelGaps && !linkAbnormal
  const message = describePath({ same, translated, complete, failed, modelNormal, gaps })
  if (!complete && (!gaps.length || !same || translated)) gaps.push(gap(message))
  if (link_checks.some(check => check.status === 'unknown')) gaps.push(gap('有序设备路径不等同于相邻接口链路状态，部分链路未核实'))
  // 精确配置模型的拒绝只支持候选，不构造成生效判据；不从 reachable=false 推导拒绝。
  return { business_path: { complete, nodes, devices, status: modelNormal ? 'normal' : 'unknown', message }, link_checks, devices,
    translated: Boolean(translated), translation_unresolved, message, gaps,
    atoms: deny ? [latestAtom('configuration-model-deny', pairId(input), 'path-verdict', 'DENY')] : [], observation_mode: SOC_LATEST }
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
        return [{ from: endpoint(step.from), to: endpoint(step.to), fromPort: text(step.fromPort).slice(0, 80),
          toPort: text(step.toPort).slice(0, 80), evidence: step.evidence }]
      })
      return steps.length ? [{ steps }] : []
    })
    if (!sections.length) return []
    for (const ref of Array.isArray(candidate.firewallVids) ? candidate.firewallVids : []) {
      if (!graphRef(ref) || !members.has(ref)) continue
      const id = deviceId(ref.replace(/^asset:(\d+)$/u, '$1'))
      if (id) devices.set(id, { ...endpoint(ref), id })
    }
    return [{ complete: complete === true && !incomplete, sections }]
  })
  if (!candidates.length) return
  const gaps = uniqueGaps([...gapRecords(network.gaps), ...records(network.candidates).flatMap(item => gapRecords(item.gaps)),
    ...(truncated ? [gap('候选路径分段较多，报告保留部分分段，原始回执可查')] : [])])
  return { candidates, devices: [...devices.values()], gaps }
}

function describePathPolicy(verdict: string, ruleId: unknown, permit: boolean, deny: boolean) {
  if (deny) return `已采集配置命中阻断策略${ruleId ? `（${ruleId}）` : ''}，实际生效待核查`
  if (verdict === 'NO_TRANSIT_FILTER') return '配置记录该设备无过境过滤'
  if (permit) return '配置判定策略放行，实际连接待核查'
  if (verdict === 'NO_RULE') return '未命中阻断策略，默认动作待核查'
  return '该设备策略数据待核查'
}

export function policyFacts(payload: unknown, devices: readonly Device[], input: Value) {
  const p = object(payload) ? payload : {}, hops = records(p.hops)
  const ids = devices.map(device => device.id)
  const usable = object(payload) && !unusable(p) && connectionMatches(p, input) && Array.isArray(p.hops)
    && hops.length === p.hops.length && ids.every(validDeviceId) && new Set(ids).size === ids.length
    && new Set(hops.map(hop => deviceId(hop.deviceId))).size === hops.length && hops.every(hop => ids.includes(deviceId(hop.deviceId)))
  const checks = devices.map(device => {
    const hop = usable ? hops.find(entry => deviceId(entry.deviceId) === device.id) : null
    const verified = !!hop && connectionMatches(hop, input) && !unusable(hop)
    const verdict = verified ? enumOf(hop.verdict) : ''
    const permit = ['PERMIT', 'ALLOW', 'NO_TRANSIT_FILTER'].includes(verdict), deny = ['DENY', 'BLOCK', 'DROP'].includes(verdict)
    const ruleId = verified ? hop.ruleId ?? null : null
    const message = describePathPolicy(verdict, ruleId, permit, deny)
    return { object: deviceLabel(device), deviceId: device.id, status: permit ? 'normal' : deny ? 'abnormal' : 'unknown', verdict, message, ruleId }
  })
  const coverage = usable && devices.length > 0 && hops.length === devices.length && checks.every(check => check.status !== 'unknown')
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
function factSequence(item: Value) {
  const id = text(item.id), node = text(item.node_id), run = text(item.run_id)
  const prefix = `${run}:${node}:`
  if (!run || !node || !id.startsWith(prefix)) return
  const suffix = id.slice(prefix.length)
  const sequence = Number(suffix)
  if (/^[1-9]\d*$/u.test(suffix) && Number.isSafeInteger(sequence)) return sequence
}

function last(items: Value[], match: (item: Value) => boolean) {
  const matches = items.filter(match)
  if (matches.length < 2) return matches[0]
  // 事实 ID 末尾的保存序号跨节点递增，报告的文本排序独立于取证先后。
  let latest = matches[0]!, sequence = factSequence(latest)
  if (sequence === undefined) return matches.at(-1)
  for (const item of matches.slice(1)) {
    const current = factSequence(item)
    if (current === undefined) return matches.at(-1)
    if (current < sequence) continue
    latest = item
    sequence = current
  }
  return latest
}

export function latestRunFact(report: Value, check: string) {
  return last(savedItems(report), item => item.check === check)
}

const savedPath = (item: Value) => item.check === 'configuration-path' && object(item.business_path)
  && (item.execution_status === 'completed' && !unusable(item)
    // 本结点后继策略回执失败，不抹去已成功读取的独立路径回执；仅用于事实展示。
    || item.execution_status === 'failed' && item.status === 'partial' && records(item.request_attempts).some(attempt =>
      attempt.name === 'get_reachability_path_by_ip' && attempt.status === 'completed' && attempt.response_received === true))
const latestPathTrafficFact = (observed: Value[]) => last(observed, item => item.check === 'pathEvidence' && object(item.path_traffic))

/** 报告顶层采用同 Run、已取得的投影；不累加可能相互重叠的日志窗。 */
export function selectBusinessEvidence(report: Value) {
  const observed = observedItems(report)
  const historical = latestPathTrafficFact(observed)?.path_traffic ?? null
  const actual = historical?.flowSummary
  const path = last(savedItems(report), item => item.check === 'configuration-path' && object(item.candidate_path))
  return { business_path: last(savedItems(report), savedPath)?.business_path ?? null, candidate_path: path?.candidate_path ?? null, path_traffic: historical,
    flow_summary: actual?.exact > 0 ? { count: actual.exact, passed_count: actual.allowed, failed_count: actual.denied }
      : historical || report.input?.from || report.input?.to ? null
        : last(observed, item => item.check === 'policyEvidence' && usableFlow(item.flow_summary))?.flow_summary ?? null }
}

const observedAtom = (item: Value, objectId: string, predicate: string, read: (value: unknown) => boolean) => records(item.atoms).some(atom =>
  atom.object_id === objectId && atom.predicate === predicate && atom.result === 'observed' && atom.applicability === 'applicable'
  && atom.provenance_verified === true && (atom.observation_mode === SOC_LATEST || isZonedObservationTime(atom.observed_at)) && read(atom.value))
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

function collectConclusionEvidence(report: Value) {
  const items = savedItems(report), observed = observedItems(report)
  const path = last(items, item => savedPath(item) || item.check === 'configuration-path' && object(item.candidate_path))
  const targetRead = last(items, item => item.check === targetConnectionCheck)
  const tcp = records(targetRead?.target_connection?.observations).at(-1)
  const { flow_summary: flows, path_traffic: traffic } = selectBusinessEvidence(report)
  const latestTraffic = latestPathTrafficFact(observed)
  const historicalFact = latestTraffic?.path_traffic.flowSummary?.exact > 0 ? latestTraffic : undefined
  const exactObservations = records(traffic?.observations).filter(event => event.match === 'EXACT' && text(event.observerIp))
  const observerIps = [...new Set(exactObservations.map(event => event.observerIp))]
  return { items, observed, path, targetRead, tcp, flows, historicalFact, observerIps }
}

type ConclusionEvidence = ReturnType<typeof collectConclusionEvidence>

function flowObservation(report: Value, { historicalFact, flows, observerIps }: ConclusionEvidence) {
  if (historicalFact && flows) {
    const window = report.scope?.time?.initial_log_window ? '近期日志初查窗' : '明确历史查询窗'
    const location = observerIps.length === 1 ? `；仅确认到观察设备 ${observerIps[0]}` : ''
    return `${window}内，SOC 已核日志 ${flows.count} 条（放行 ${flows.passed_count}、拒绝 ${flows.failed_count}）${location}；未证明报障会话失败或恢复`
  }
  if (flows?.failed_count && flows?.passed_count) return 'SOC查询窗内同时有放行和阻断记录'
  if (flows?.failed_count) return 'SOC查询窗内有阻断记录'
  return flows?.passed_count ? 'SOC查询窗内有放行记录' : ''
}

function businessObservations(report: Value, evidence: ConclusionEvidence) {
  const { observed, path, targetRead } = evidence
  const input = report.input
  const offline = (['source', 'target'] as const).filter(side => observed.some(item => boundState(report, item, side, false))
    && !observed.some(item => boundState(report, item, side, true))).map(side => side === 'source' ? '源端' : '目标')
  const listenerClosed = observed.some(item => observedListener(input, item, 'not-listening')) && !observed.some(item => observedListener(input, item, 'listening'))
  const listenerNoRecord = last(observed, item => item.check === 'portEvidence')?.status_detail === 'NO_RECORD'
  return [
    flowObservation(report, evidence),
    ...(offline.length ? [`SOC最新记录${offline.join('、')}离线`] : []),
    ...(path && hasAbnormal(path, 'link_checks') ? ['SOC路径记录有链路异常'] : []),
    ...(path && hasPathBlock(input, path) ? ['SOC配置有策略阻断线索'] : []),
    ...(listenerClosed ? ['SOC记录目标端口未监听'] : listenerNoRecord ? ['SOC暂无目标端口记录'] : []),
    ...(targetRead && text(targetRead.message) ? [targetRead.message] : []),
  ].filter(Boolean)
}

function findDocumentedRejection(causes: Value[], observed: Value[]) {
  const policySupport = causes.find(cause => cause.id === 'policy-block' && cause.status === 'supported')
  const refs = policySupport?.support_evidence_ids
  if (!Array.isArray(refs)) return undefined
  const fact = last(observed, item => item.check === 'path-event-detail' && item.event_detail?.ruleId && item.event_detail?.observerIp && refs.includes(item.id))
  if (!fact) return undefined
  const source = records(fact.evidence_sources).find(item => item.name === 'get_event_by_id' && text(item.source_id))
  return source ? { fact, source } : undefined
}

type DocumentedRejection = ReturnType<typeof findDocumentedRejection>

function projectRootCause(previous: Value, causes: Value[], rejection: DocumentedRejection) {
  const root = object(previous.rootCause) ? previous.rootCause : { status: 'UNKNOWN(未知)', statusCode: 'UNKNOWN', title: '根因尚未确认' }
  const supported = causes.find(cause => cause.status === 'supported' && cause.id !== 'insufficient-evidence')
  const note = rejection
    ? `设备 ${rejection.fact.event_detail.observerIp} 的规则 ${rejection.fact.event_detail.ruleId} 在故障窗内记录正向拒绝（来源：${rejection.source.source_id} / ${rejection.source.name}）；无同次原客户端失败回执，未确认根因。`
    : '已取得的SOC记录与候选支持仅为线索；实际连接及剩余候选仍需对应证据确认。'
  if (supported && ['UNKNOWN', 'INSUFFICIENT_CAPABILITY'].includes(root.statusCode)
    && !causes.some(cause => ['confirmed', 'conflict'].includes(cause.status))) {
    return { useSupport: true, rootCause: { ...root, statusCode: 'SUPPORTED', status: 'SUPPORTED(得到支持)', title: supported.title,
      supportingFacts: supported.support?.evidence_ids ?? supported.support_evidence_ids ?? [], note } }
  }
  const remaining = causes.some(cause => !['refuted', 'confirmed'].includes(cause.status) && cause.id !== 'insufficient-evidence')
  const showNote = remaining && !['CONFIRMED', 'CONFLICT'].includes(root.statusCode)
  return { useSupport: false, rootCause: { ...root, ...(showNote ? { note } : {}) } }
}

function projectPartialFailures(previous: Value, targetRead?: Value) {
  const partialFailures = structuredClone(previous.partialFailures)
  if (partialFailures && targetRead?.status_detail === 'NO_MATCH' && targetRead.execution_status === 'completed') {
    for (const key of ['noData', 'successNoMatch']) partialFailures[key] = [...new Set([...(partialFailures[key] ?? []), targetConnectionCheck])]
    partialFailures.inconclusive = records(partialFailures.inconclusive).filter(item => item.check !== targetConnectionCheck)
    partialFailures.unknownEvidence = (partialFailures.unknownEvidence ?? []).filter((check: string) => check !== targetConnectionCheck)
  }
  return partialFailures
}

type EvidenceObjectKind = 'policy_checks' | 'candidate_policy_checks' | 'link_checks'
type EvidenceObjectRef = { factId: string; kind: EvidenceObjectKind; object: string }
type AddRecommendation = (title: string, owner: string, completionCriteria: string, evidence: Value[], objects?: EvidenceObjectRef[]) => void
const objectRefs = (item: Value, kind: EvidenceObjectKind, rows: Value[]) => rows.map(row => ({ factId: text(item.id), kind, object: text(row.object) }))

function recommendPathPriority(path: Value | undefined, add: AddRecommendation) {
  if (!path) return
  const abnormal = records(path.link_checks).filter(check => check.status === 'abnormal' && text(check.object))
  if (abnormal.length) add(`优先核对链路 ${abnormal.map(check => check.object).join('、')}`, '网络维护人员',
    '核对故障时原连接是否经过这些接口，并核实相邻设备的接口和转发记录。', [path], objectRefs(path, 'link_checks', abnormal))
  else if (!path.business_path?.complete && path.candidate_path?.candidates?.length) add('核实源端首跳和中间三层转发链', '网络维护人员',
    '按已查到的候选接入关系核对首跳网关和实际去回程。有关联的 NAT 记录时继续核对转换前后的设备与接口。', [path])
}

function recommendTargetReadGap(report: Value, targetRead: Value, subject: string, add: AddRecommendation) {
  const window = targetRead.source_query_window ?? report.scope?.time?.query_window
  const interval = `${window?.from ?? '原窗口'} 至 ${window?.to ?? '原窗口'}；${targetRead.message}`
  if (targetRead.status_detail === 'READ_FAILED') {
    const attempt = records(targetRead.request_attempts).findLast(item => item.status === 'failed')
    const denied = [401, 403].includes(attempt?.http_status) || [401, 403, '401', '403', 'FORBIDDEN', 'UNAUTHORIZED'].includes(attempt?.error_code)
    add(`核对 ${subject} 的 SOC 目标侧读证据停点`, 'SOC 平台维护责任方',
      `${interval}${denied ? '。仅核对现有授权，不换凭据、不重试。' : '。按原回执核对失败阶段，不扩窗。'}`, [targetRead])
  } else if (['SOURCE_MISMATCH', 'BINDING_UNAVAILABLE'].includes(targetRead.status_detail)) {
    add(`核清 ${subject} 的后端和观察设备绑定`, '资产与目标主机维护人员',
      `${interval} 请核原资产、采集来源和网卡，不以同 IP 代替同设备。`, [targetRead])
  } else {
    add(`核对 ${subject} 的原客户端失败与同时间本机记录`, '原客户端与目标主机维护人员',
      `${interval} 请提供原错误、源端口、失败阶段和同一后端当时保存的记录。`, [targetRead])
  }
}

function recommendTargetConnection(report: Value, { tcp, targetRead, historicalFact, flows, observerIps }: ConclusionEvidence, add: AddRecommendation) {
  const subject = service(report.input)
  if (tcp && targetRead) {
    const candidate = targetRead.target_connection.association === 'CANDIDATE'
    const process = tcp.process?.name
    const timestamp = tcp.observedAt
    add(`${candidate ? '先核后端与失败请求，再' : ''}核对 ${subject} ${process} 的应用访问与错误日志`, '原客户端与目标应用维护人员',
      `目标 ${subject} 的 ${process} 在 ${timestamp} 有观察（源端口 ${tcp.sourcePort} 为例）；请先提供原客户端失败时间、源端口、失败阶段和请求/会话 ID，${candidate ? '核对 NAT/VIP 对应的同一后端后，' : ''}再按同请求 ID 从已有应用访问/错误日志核查。该具体访问尚无已核的应用日志读取入口；不将 TCP 事件当成应用成功或失败。`, [targetRead])
  } else if (targetRead) {
    recommendTargetReadGap(report, targetRead, subject, add)
  } else if (historicalFact && flows && flows.passed_count > 0 && flows.failed_count === 0 && observerIps.length === 1) {
    add(`核对目标 ${subject} 是否收到该连接或返回响应`, '目标主机或网络维护人员',
      '从目标既有日志核对原连接同次入站或回包；仅有防火墙放行不能证明目标收到或故障已恢复。', [historicalFact])
  }
}

function recommendPathPolicies(path: Value | undefined, observed: Value[], add: AddRecommendation) {
  if (path) {
    const checks = records(path.policy_checks).filter(check => check.status !== 'normal' && text(check.object))
    for (const check of checks) add(`${check.status === 'abnormal' ? '核对可能的阻断策略' : '补齐策略数据'}：${check.object}`, '网络设备维护人员',
      '取得该设备对冻结连接的匹配规则、默认动作及同会话处理结果，或注明缺失范围', [path], objectRefs(path, 'policy_checks', [check]))
  }
  const related = last(observed, item => item.check === 'pathEvidence' && records(item.candidate_policy_checks).length > 0)
  const incomplete = records(related?.candidate_policy_checks).filter(check => check.count > 0 && text(check.object))
  if (incomplete.length && related) add(`核查未能解析的设备策略：${incomplete.map(check => check.object).join('、')}`, '网络设备维护人员',
    '补齐相应规则的解析结果，并核对其与实际业务路径的关系', [related], objectRefs(related, 'candidate_policy_checks', incomplete))
}

function recommendMissingPath(input: Value, { path, items, observed }: ConclusionEvidence, add: AddRecommendation) {
  const attempted = last(items, item => item.check === 'configuration-path' && item.execution_status !== 'not_executed')
  if (attempted && !path?.business_path?.complete && !path?.candidate_path) {
    const route = last(observed, item => item.check === 'routeEvidence')
    add(path?.translated
      ? `核对 ${input.source.ip} → ${input.target.ip} 的NAT映射及转换前后设备路径与策略`
      : `补齐 ${input.source.ip} → ${input.target.ip} 的实际首跳、设备与接口路径`, '网络维护人员',
    '按顺序核对实际经过的设备和相邻接口，并核实回程；有NAT时关联转换前后连接', route ? [attempted, route] : [attempted])
  } else if (path) {
    const unclear = records(path.link_checks).filter(check => check.status === 'unknown' && text(check.object))
    if (unclear.length) add('核查已列路径中的相邻设备接口与链路状态', '网络维护人员',
      '取得这些相邻接口各自带来源的链路状态，或注明缺失范围', [path], objectRefs(path, 'link_checks', unclear))
  }
}

function currentTargetOfflineFact(report: Value, observed: Value[]) {
  if (report.scope?.time?.query_window || report.input.from || report.input.to) return undefined
  return last(observed, item => boundState(report, item, 'target', false)
    && records(item.atoms).some(atom => atom.id === 'target-current-probe' && atom.value === false))
}

function collectBusinessRecommendations(report: Value, evidence: ConclusionEvidence, rejection: DocumentedRejection) {
  const { items, observed, path, tcp } = evidence
  const input = report.input
  const next: Value[] = []
  const add: AddRecommendation = (title, owner, completionCriteria, facts, evidenceObjects) => {
    next.push({ recommendationId: `R${next.length + 1}`, title, owner, completionCriteria,
      verificationMethod: '只读核对同一对象、来源与观测时间，不在本次执行变更或主动探测',
      authorization: '只读核查', category: '核查建议(只读)', state: 'PENDING', stateLabel: 'PENDING(待处理)',
      evidenceRefs: [...new Set(facts.map(item => text(item.id)).filter(Boolean))],
      ...(evidenceObjects?.length ? { evidenceObjects } : {}) })
  }
  if (rejection) add(`核对原客户端同次失败是否命中设备 ${rejection.fact.event_detail.observerIp} 的规则 ${rejection.fact.event_detail.ruleId}`,
    '客户端或网络设备维护人员', '只读关联原客户端同次失败回执与该设备的已核拒绝原文；没有对应回执则保留候选支持，不确认根因。', [rejection.fact])
  const currentTargetOffline = currentTargetOfflineFact(report, observed)
  if (currentTargetOffline) add(`核对目的设备 ${input.target.ip} 的运行状态及接入接口`, '目标主机或接入网络维护人员',
    '核对同一目标的设备运行状态和接入接口记录，区分设备自身故障与接入链路故障；再从原客户端复测这一条连接。', [currentTargetOffline])
  recommendPathPriority(path, add)
  recommendTargetConnection(report, evidence, add)
  const pending = last(items, item => item.check === 'portEvidence' && item.execution_status !== 'not_executed')
  if (!tcp && pending && (!observedListener(input, pending, 'listening') || observedListener(input, pending, 'not-listening'))) {
    add(`核查目标服务 ${service(input)} 的监听进程与服务状态`, '目标主机系统管理员',
      '取得对应端口的监听进程、服务运行状态及主机防火墙的只读记录', [pending])
  }
  recommendPathPolicies(path, observed, add)
  if (!tcp) recommendMissingPath(input, evidence, add)
  return next
}

function prioritizeRecommendations(next: Value[], primary: Value | undefined) {
  // 先核对已发生的 SOC 通道故障，再保留其他证据对应的建议。
  if (text(primary?.title) && primary?.owner === 'SOC 平台维护责任方') next.unshift(primary)
  const used = new Set<string>()
  return next.map((recommendation, index) => {
    let id = (index === 0 ? text(recommendation.recommendationId) : '') || `R${index + 1}`
    while (used.has(id)) id = `R${Number(id.slice(1)) + 1}`
    used.add(id)
    return id === recommendation.recommendationId ? recommendation : { ...recommendation, recommendationId: id }
  })
}

/** 添加现场可读结论和只读建议，不将观察事实升格为因果确认。 */
export function enrichBusinessConclusion(report: Value, previous: Value) {
  const input = report.input
  if (!text(input?.source?.ip) || !text(input?.target?.ip) || !text(input?.protocol) || !Number.isSafeInteger(input?.port)) return previous
  const evidence = collectConclusionEvidence(report)
  const causes = assessBusinessSupport(report)
  const rejection = findDocumentedRejection(causes, evidence.observed)
  const { rootCause, useSupport } = projectRootCause(previous, causes, rejection)
  const observations = businessObservations(report, evidence)
  const observedStatus = observations.length ? `${observations.join('；')}；当前连接待核实` : '尚未核实该连接是否失败'
  const confirmed = rootCause.statusCode === 'CONFIRMED'
  const partialFailures = projectPartialFailures(previous, evidence.targetRead)
  const projected = { ...previous, currentStatus: confirmed ? previous.currentStatus : observedStatus, ...(useSupport ? { currentStatusCode: 'SUPPORTED' } : {}),
    ...(partialFailures ? { partialFailures } : {}), incidentSummary: `业务访问排查：${input.source.ip} 访问 ${service(input)}`, rootCause }
  const primary = previous.primaryRecommendation
  // 端点身份待确认时，保留原首条建议。
  const identityBlocked = report.identity_blocker?.kind === 'endpoint-identity-ambiguity'
    || ['source', 'target'].some(side => report.endpoint_identities?.[side]?.status === 'ambiguous')
  if (identityBlocked || primary?.recommendationId === 'endpoint-identity' || confirmed) return projected
  const next = collectBusinessRecommendations(report, evidence, rejection)
  if (!next.length) return projected
  const prioritized = prioritizeRecommendations(next, primary)
  return { ...projected, primaryRecommendation: prioritized[0], followupRecommendations: prioritized.slice(1),
    recommendationLifecycle: prioritized.map(item => ({ recommendationId: item.recommendationId, state: item.state, stateLabel: item.stateLabel })) }
}
