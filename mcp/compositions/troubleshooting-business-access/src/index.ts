import { preparingAlert } from './alert-ready.ts'
import { isIP } from 'node:net'
import { localizedFindings, reconcilePolicyChecks } from './localized-findings.ts'
import { unusable } from './link-evidence.ts'
import { addressOnlyEvidence, alertWindow, availabilitySide, endpointIdentities, endpointVerificationNeeded, evidenceLoop, identityBlocker, identityBlockedChecks } from './evidence-loop.ts'
import { controlledDiagnosticProposal } from '@harness-platform/security-operations/controlled-diagnostic-proposal.ts'
import { businessConfirmCriteria, normalizeDiagnosticAtoms } from '@harness-platform/security-operations/diagnostic-atoms.ts'
import { unpack, rows, type Soc } from '@harness-platform/security-operations/action-api.ts'
import { faultReportArtifacts } from './generated/fault-report/index.mjs'
import { assessBusinessSupport, candidateNetworkPath, candidatePolicyFacts, combinePathFacts, enrichBusinessConclusion, flowFacts, latestState, pathFacts, policyFacts, portFacts, selectBusinessEvidence, socLocalTime } from './business-evidence.ts'
import { buildConclusion } from '@harness-platform/security-operations/reports/conclusion.ts'
import { diagnosticTime, candidateStates, evaluateCandidate } from '@harness-platform/security-operations/diagnostic-context.ts'
import { devicePolicyRead, eligiblePathTraffic, localTargetListener, pathEventRead, pathTrafficRead, policyFlowRead, sourceTcpAction, targetConnectionIdentity, targetConnectionRead, targetPortRead, toolPoolV1 } from './tool-pool-v1.ts'
import { secPathEventReceipt, secPathLogQuery, secPathObservation, secPathRules } from './device-policy-snapshot.ts'
import { mergePathEventDetail, projectPathTraffic } from './path-traffic.ts'
import { targetConnectionCheck, targetConnectionPage, targetConnectionPlan, targetConnectionReceipt, targetIdentityMatches, targetSourceRef } from './target-connection.ts'

type Value = Record<string, any>
/** 按当前真实响应结构给具体缺口；SOC自带gaps与日志窗原样保留。 */
export function evidenceSummary(input: Value) {
      const p = input.payload ?? {}, iso = (v: any) => Number.isFinite(v) ? new Date(v).toISOString() : null
      const list = (v: any) => Array.isArray(v) ? v : []
      if (input.check === 'portEvidence') {
        const empty = !p.recordedAt && !p.source && !p.service
        return { status: p.status ?? 'unknown', source_window: null, gaps: [
          `SOC端口证据 status=${p.status ?? '缺失'}${empty ? '，recordedAt/source/service 均为空' : ''}`,
          '端口无记录不等于未监听；也不证明端口开放或服务正常'] }
      }
      if (input.check === 'policyEvidence') {
        const exact = list(p.exact), destination = list(p.destination)
        return { status: p.status ?? 'unknown', source_window: p.sinceEpochMs ? { from: iso(p.sinceEpochMs), scope: 'POLICY_FLOW', note: 'SOC日志查询起始，不等于用户故障起点或历史窗' } : null, gaps: [
          `SOC策略流证据 status=${p.status ?? '缺失'}，exact=${exact.length}项，destination=${destination.length}项`,
          exact.length || destination.length ? '静态候选策略不等于实际生效，未证明该五元组被阻断' : '无精确目的项可评估；空结果不证明放行，也不证明阻断'] }
      }
      if (input.check === 'pathEvidence') {
        const tv = p.trafficEvidence ?? {}, candidates = list(p.candidatePolicies)
        const applicability = [...new Set(candidates.map((c: Value) => c?.applicability).filter(Boolean))].join('/') || '无候选'
        return { status: p.status ?? 'unknown', source_window: Number.isFinite(tv.windowStartMs) || Number.isFinite(tv.windowEndMs) ? { from: iso(tv.windowStartMs), to: iso(tv.windowEndMs), scope: tv.scope ?? '未知范围', note: 'SOC返回的日志查询窗，不代表用户故障起点或历史窗' } : null, gaps: [
          `pathEvidence sameSessionConfirmed=${p.sameSessionConfirmed === true}，logQueryAttempts=${p.logQueryAttempts ?? 0}，probeWindowRequested=${p.probeWindowRequested === true}`,
          ...list(tv.gaps),
          `候选策略${candidates.length}项，applicability=${applicability}；适用性未确认，不作为策略阻断确认`] }
      }
      if (input.check === 'routeEvidence') {
        return { status: p.status ?? 'unknown', source_window: null, gaps: [
          `SOC路由候选 status=${p.status ?? '缺失'}，candidates=${list(p.candidates).length}项`,
          ...list(p.gaps),
          '静态路由候选不证明实际转发、首跳或回程'] }
      }
      return { status: 'unknown', source_window: null, gaps: ['当前检查无已适配的响应结构；保留原文，不推断'] }
}

// 原生分支分别推进各自的证据依赖；这里只核对最终终结分支，不生成固定检查清单。
export const branchItems = Object.freeze(['source', 'target', 'path'] as const)
const optionalBranchItems = Object.freeze(['source-state', 'target-state', 'source-alerts', 'target-alerts', 'path', 'tcp'] as const)
const acceptedBranchItems = new Set([...branchItems, ...optionalBranchItems])
const causeDefinitions = [
  ['source-abnormal', '源端异常'], ['target-offline', '目标离线'],
  ['service-not-listening', '服务未监听'], ['policy-block', '策略阻挡'],
  ['link-abnormal', '链路异常'], ['authentication', '认证问题'], ['insufficient-evidence', '证据不足'],
] as const
const causeStates = candidateStates
const candidateRules = [
  { id: 'source-abnormal', title: '源端异常', support: [{ predicate: 'source-online', value: false }], confirm: [], refute: [{ predicate: 'source-online', value: true }] },
  { id: 'target-offline', title: '目标离线', support: [{ predicate: 'target-online', value: false }], confirm: [], refute: [{ predicate: 'target-online', value: true }] },
  { id: 'service-not-listening', title: '服务未监听', support: [{ predicate: 'listener-state', value: 'not-listening' }], confirm: [], refute: [{ predicate: 'listener-state', value: 'listening' }] },
  { id: 'policy-block', title: '策略阻挡', support: [{ predicate: 'path-verdict', value: 'BLOCKED' }, { predicate: 'path-verdict', value: 'DENY' }, { predicate: 'verified-path-event', value: 'DENY' }], confirm: [], refute: [{ predicate: 'path-verdict', value: 'ALLOW' }, { predicate: 'path-verdict', value: 'REACHABLE' }] },
  { id: 'link-abnormal', title: '链路异常', support: [{ predicate: 'path-verdict', value: 'UNREACHABLE' }], confirm: [], refute: [{ predicate: 'path-verdict', value: 'REACHABLE' }] },
  { id: 'authentication', title: '认证问题', support: [{ predicate: 'business-auth', value: 'failed' }], confirm: [], refute: [{ predicate: 'business-auth', value: 'passed' }] },
  { id: 'insufficient-evidence', title: '证据不足', support: [], confirm: [], refute: [] },
] as const
const allowedReads = Object.freeze({ master: ['list_soc_asset', 'get_soc_asset_by_asset_id', targetPortRead.operation, 'get_soc_asset_collection_capability', 'get_soc_asset_online_transitions', targetConnectionIdentity.sources, targetConnectionIdentity.resolve], detect: ['list_detect_alert', 'get_detect_alert_group_members'], graph: ['get_reachability_path_by_ip', 'get_reachability_acl_hit', 'get_graph_path_query', 'get_reachability_route_candidates', policyFlowRead.operation, pathTrafficRead.operation], event: [pathEventRead.operation, targetConnectionRead.operation],
  response: [sourceTcpAction.discovery.definitions, sourceTcpAction.discovery.candidates],
  ingest: [devicePolicyRead.operation] })
function readonlyMapping(frozen: Value, targetAssetId?: number, initialWindow?: Value): Record<string, [string, string, Value]> {
  const pair = { srcIp: frozen.source.ip, dstIp: frozen.target.ip }
  const connection = { ...pair, port: frozen.port, protocol: frozen.protocol }
  const lookup = initialWindow ?? frozen
  return {
    ...(targetPortRead.phaseA ? { portEvidence: [targetPortRead.alias, targetPortRead.operation, { ip: frozen.target.ip, port: frozen.port, protocol: frozen.protocol }] as [string, string, Value] } : {}),
    routeEvidence: ['graph', 'get_reachability_route_candidates', pair],
    ...(policyFlowRead.phaseA ? { policyEvidence: [policyFlowRead.alias, policyFlowRead.operation, connection] as [string, string, Value] } : {}),
    ...(eligiblePathTraffic({ ...frozen, from: lookup.from, to: lookup.to }) ? { pathEvidence: [pathTrafficRead.alias, pathTrafficRead.operation,
      { ...connection, probeStartMs: Date.parse(lookup.from), probeEndMs: Date.parse(lookup.to) }] as [string, string, Value] } : {}),
    collectionCapability: ['master', 'get_soc_asset_collection_capability', { assetId: targetAssetId }],
  }
}
const policy = Object.freeze({ readonly: true, active_probes: false, automatic_remediation: false, request_limit: 48, max_branch_rounds: 2 })
type Context = { runId: string; nodeId: string; signal: AbortSignal; shared: Value; progress(value: Value): void; call<T>(call: () => Promise<T>): Promise<T> }
const endpoint = { type: 'object', additionalProperties: false, required: ['ip'], properties: { ip: { type: 'string', minLength: 1 }, assetId: { type: 'integer', minimum: 1 } } }
export const inputSchema = { type: 'object', additionalProperties: false, required: ['source', 'target', 'protocol', 'port'], properties: {
  source: endpoint, target: endpoint, protocol: { type: 'string', enum: ['tcp', 'udp'] }, port: { type: 'integer', minimum: 1, maximum: 65535 },
  resume_run_id: { type: 'string', pattern: '^run-[0-9a-f-]{36}$', description: '公开延续入口：继承同冻结范围、同版本已保存诊断；未知执行不重放。' },
   faultStartedAt: { type: ['string', 'null'], description: '故障开始时间；未知可省略或null，不阻挡当前状态检查。' },
  from: { type: 'string', description: '可选历史证据查询窗，与to同时提供；只查已有日志，不发探测，也不代表故障起点。' }, to: { type: 'string', description: '固定窗口终点，ISO-8601且带Z或UTC偏移。' },
  includeEventDetail: { type: 'boolean', description: '需核实防火墙接口、进出方向或日志规则原文时才设为 true；最多按索引和事件 ID 回读一条匹配的已有记录，不搜索、不探测。' },
  sourcePort: { type: 'integer', minimum: 1, maximum: 65535, description: '可选，已知原请求源端口，用于收窄目标侧历史 TCP 观察；不是客户端失败证明。' },
} }
const timed = (value: unknown): value is string => typeof value === 'string' && /T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(value) && Number.isFinite(Date.parse(value))
const object = (value: any): value is Value => value !== null && typeof value === 'object' && !Array.isArray(value)
const assetId = (value: any): value is number => Number.isSafeInteger(value) && value > 0
const assetType = (asset: Value) => typeof asset.assetType === 'string' ? asset.assetType.trim().toLowerCase() : ''
const hostTypes = new Set(['host', 'server'])
// 仅折叠已有 SOC 类型与归属证据的组件；未知类型、独立设备、同宿主的多台主机不能据此合并。
const endpointComponentTypes = new Set(['waf'])
function endpointCandidate(asset: Value) {
  const network = object(asset.network) && Object.fromEntries(['vlan','gateway','accessDeviceId','policyDomain','egressId','natDomain']
    .filter(key => typeof asset.network[key] === 'string' || Number.isSafeInteger(asset.network[key])).map(key => [key,asset.network[key]]))
  return { ...(network && {network}), assetId: asset.assetId, ip: asset.ip, hostname: typeof asset.hostname === 'string' ? asset.hostname : null,
    assetType: typeof asset.assetType === 'string' ? asset.assetType : null, hostAssetId: assetId(asset.hostAssetId) ? asset.hostAssetId : null,
    selector: { ip: asset.ip, assetId: asset.assetId } }
}
function redact(value: any): any {
  if (Array.isArray(value)) return value.map(redact)
  if (typeof value === 'string') return value.replace(/\bBearer\s+[^\s"'<>]+/gi, 'Bearer [REDACTED]').replace(/((?:password|passwd|token|api[_-]?key|secret|authorization|cookie)\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&<>]+)/gi, '$1[REDACTED]')
  if (!object(value)) return value
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, /password|passwd|token|api.?key|secret|private.?key|credential|authorization|cookie/i.test(key) ? '[REDACTED]' : redact(entry)]))
}
function recordProgress(context: Context, value: Value) {
  try { context.progress(value) }
  catch (cause: any) { throw Object.assign(new Error(cause instanceof Error ? cause.message : String(cause)), { cause, persistenceFailure: true }) }
}
function store(context: Context, check: string, status: string, facts: Value, receipts: Value[] = [], compositionExecution?: 'completed' | 'unknown') {
  context.signal.throwIfAborted()
  const attemptedReceipts = receipts.filter(receipt => receipt.attempted === true)
  const receivedReceipts = attemptedReceipts.filter(receipt => receipt.response_received === true)
  const requestFailed = receipts.some(receipt => receipt.error)
  const requestStarted = attemptedReceipts.length > 0
  const sequence = ++context.shared.evidence_sequence
  const id = `${context.runId}:${context.nodeId}:${sequence}`
  // 快照asOf是读取快照时间，不冒充告警发生或终端观测时间。
  const sourceTimes = (facts.source_observations ?? []).map((entry: Value) => entry.observedAt)
  const times = sourceTimes.filter(timed)
  const usesSocClock = facts.stateEvidence?.timeBasis === 'DATABASE_LOCAL' && sourceTimes.some(socLocalTime)
  const fact = { ...redact(facts), id, node_id: context.nodeId, check, status, run_id: context.runId, recorded_at: new Date().toISOString(),
    observed_at: times.length === 1 ? times[0] : null, source_timezone: times.length === 1 ? times[0].match(/(?:Z|[+-]\d{2}:\d{2})$/i)?.[0] : usesSocClock ? 'DATABASE_LOCAL' : 'unknown',
    executed: compositionExecution === 'completed' || receivedReceipts.length > 0 ? true : requestStarted || compositionExecution ? null : false,
    execution_status: compositionExecution ?? (!requestStarted ? 'not_executed' : requestFailed ? 'failed' : receivedReceipts.length ? 'completed' : 'unknown'),
    business_result: 'inconclusive', protocol: context.shared.input.protocol, port: context.shared.input.port,
    execution_point: { kind: attemptedReceipts.length ? 'SOC_READONLY' : 'PLATFORM_ANALYSIS', services: [...new Set(attemptedReceipts.map(receipt => receipt.serverId))], message: 'SOC查询服务不是业务源终端执行点' },
    applicability: facts.applicability ?? { status: attemptedReceipts.length ? 'applicable' : 'unknown', reason: '只对冻结对象读取既有SOC记录；不推定终端动作可用' },
    source: redact(facts.source) ?? receivedReceipts.map(receipt => ({ source_id: receipt.serverId, name: receipt.operation, id: receipt.id })),
    evidence_sources: receivedReceipts.map(receipt => ({ source_id: receipt.serverId, name: receipt.operation, id: receipt.id })),
    request_attempts: receipts.map(receipt => ({ id: receipt.id, source_id: receipt.serverId, name: receipt.operation,
      attempted: receipt.attempted, response_received: receipt.response_received,
      status: !receipt.attempted ? 'not_executed' : receipt.error ? 'failed' : receipt.response_received ? 'completed' : 'unknown',
      ...(receipt.error ? { error: receipt.error, error_code: receipt.error_code, http_status: receipt.http_status, mcp_status: receipt.mcp_status, stage: receipt.stage } : {}) })),
    gaps: [...(facts.gaps ?? []), ...(!times.length && !usesSocClock ? [{ status: 'unknown', reason: '上游未提供可核观测时间；查询窗口和记录时间不替代观测时间' }] : [])],
    conflicts: facts.conflicts ?? [], atoms: Array.isArray(facts.atoms) ? facts.atoms : [], raw_receipt_refs: attemptedReceipts.filter(receipt => receipt.response_received || receipt.error).map(receipt => ({ run_id: context.runId, node_id: context.nodeId, receipt_id: receipt.id })) }
  recordProgress(context, { status: 'completed', completed: 1, total: 1, result: { kind: 'fault-check', status, item_count: 1, items: [fact], raw_receipts: receipts } })
  if (context.shared.diagnostic_loop?.defer_append) {
    context.shared.diagnostic_loop.staged.push({ fact, receipts })
  } else {
    context.shared.facts[id] = fact
    for (const receipt of receipts) context.shared.receipts[receipt.id] = receipt
    reassess(context, fact)
  }
  return fact
}
function reassess(context: Context, fact: Value) {
  const all = Object.values<Value>(context.shared.facts).filter(item => item.run_id === context.runId)
  const atoms = all.flatMap(item => Array.isArray(item.atoms)
    ? item.atoms.filter((atom: Value) => atom.predicate !== 'verified-path-event') : [])
  const { input, scope, facts } = context.shared
  const window = scope.time.query_window ?? scope.time.initial_log_window
  if (window) {
    const from = Math.max(Date.parse(window.from), Date.parse(scope.time.fault_started_at ?? window.from))
    const to = Date.parse(window.to)
    const completed = (item: Value, check: string, operation: string) => item?.check === check
      && item.run_id === context.runId && item.execution_status === 'completed' && item.status === 'observed'
      && item.protocol === input.protocol && item.port === input.port
      && Array.isArray(item.evidence_sources) && item.evidence_sources.some((source: Value) => source?.name === operation)
    for (const item of all) {
      if (!completed(item, 'path-event-detail', pathEventRead.operation) || !item.event_ref || !item.event_detail?.ruleId) continue
      const parent = facts[item.path_fact_id], traffic = parent?.path_traffic
      if (!completed(parent, 'pathEvidence', pathTrafficRead.operation) || !traffic?.connectionMatches || !traffic.windowMatches
        || traffic.requestedWindow?.startMs !== Date.parse(window.from) || traffic.requestedWindow?.endMs !== to
        || !Array.isArray(traffic.observations) || !item.event_ref.index || !item.event_ref.id) continue
      const sameRef = (row: Value) => row?.index === item.event_ref.index && row?.id === item.event_ref.id
      if (!Array.isArray(item.detail_reads) || !item.detail_reads.some((row: Value) => row?.status === 'VERIFIED' && sameRef(row))) continue
      const event = traffic.observations.find(sameRef), detail = item.event_detail
      if (event?.match !== 'EXACT' || event.direction !== 'FORWARD' || event.action !== 'DENY'
        || event.srcIp !== input.source.ip || event.dstIp !== input.target.ip || event.dstPort !== input.port || event.protocol !== input.protocol.toUpperCase()
        || input.sourcePort !== undefined && event.srcPort !== input.sourcePort
        || !event.observerIp || event.observerIp !== detail.observerIp || event.eventTimeMs !== detail.eventTimeMs
        || !Number.isSafeInteger(event.eventTimeMs) || !(event.eventTimeMs >= from && event.eventTimeMs < to)) continue
      // 仅支持候选；设备事件不是原客户端同次失败，也不产生确认原子。
      atoms.push({ id: item.id, object_id: `pair:${input.source.ip}->${input.target.ip}`, predicate: 'verified-path-event',
        value: 'DENY', observed_at: new Date(event.eventTimeMs).toISOString(), applicability: 'applicable', result: 'observed', provenance_verified: true })
    }
  }
  const permissionGaps = all.filter(item => /(?:401|403|forbidden|unauthorized|权限拒绝)/i.test(JSON.stringify(item.error ?? item.message ?? ''))).map(item => item.id)
  const timedCauses = candidateRules.map(rule => {
    const objectId = rule.id === 'source-abnormal' ? `asset:${context.shared.assets.source?.assetId}`
      : rule.id === 'target-offline' ? `asset:${context.shared.assets.target?.assetId}` : `pair:${context.shared.input.source.ip}->${context.shared.input.target.ip}`
    // SOC接入认证失败是本次取证停点，不能污染每个业务根因的六态。
    // 当前业务组合没有同一后端的本机未监听与原失败请求到达的独立实证。端口标签或服务快照不能补齐判据。
    const listener = rule.id === 'service-not-listening'
    const window = listener ? context.shared.scope.time.query_window ?? undefined : undefined
    const evaluation = evaluateCandidate({ ...rule, confirm: listener ? [] : businessConfirmCriteria[rule.id] ?? [] }, atoms, objectId, [], { window })
    const message = rule.id === 'authentication'
      ? '只有业务应用自身认证原子才可支持该候选；SOC通道401/403仅记录能力/权限缺口。'
      : evaluation.status === 'supported' ? '已有适用、带来源和观测时间的原子支持候选，但尚无完整确认判据。'
      : evaluation.status === 'refuted' ? '已有同对象、同适用时间范围内的反驳原子；仍保留原证据链。'
      : evaluation.status === 'insufficient_capability' ? '仅因明确权限拒绝进入能力/权限不足；传输失败和NO_DATA不作此结论。'
      : '没有满足该候选判据的适用原子；未知不等于反驳。'
    return { ...evaluation, message, support: { status: evaluation.status === 'supported' ? 'supported' : 'unknown', evidence_ids: evaluation.support_evidence_ids },
      refutation: { status: evaluation.status === 'refuted' ? 'refuted' : 'unknown', evidence_ids: evaluation.refutation_evidence_ids } }
  })
  const causes = assessBusinessSupport({ run_id: context.runId, input, scope, items: all, causes: timedCauses })
  context.shared.causes = causes
  const round = { id: `round-${context.shared.rounds.length + 1}`, node_id: context.nodeId, recorded_at: new Date().toISOString(),
    known_facts: all.map(item => item.id), candidates: structuredClone(causes), evidence_ids: [fact.id], gaps: fact.gaps ?? [],
    distinguishing_next_check: null, next_check: null, reason: fact.message ?? fact.check }
  context.shared.rounds.push(round)
  recordProgress(context, { status: 'completed', result: { kind: 'fault-check', status: fact.status, item_count: 1, items: [fact], raw_receipts: Object.values<Value>(context.shared.receipts).filter(receipt => fact.raw_receipt_refs.some((ref: Value) => ref.receipt_id === receipt.id)), causes, rounds: [round] } })
}
function report(input: Value, context: Context, terminal: string) {
  const facts = Object.values<Value>(context.shared.facts)
  const identities = endpointIdentities(facts)
  const blocker = identityBlocker(identities)
  const unexecuted = blocker ? identityBlockedChecks(blocker, facts) : []
  const confirmed = !blocker && context.shared.causes.some((cause: Value) => cause.status === 'confirmed') && !context.shared.causes.some((cause: Value) => cause.status === 'conflict')
  const ordered = [...facts].sort((left, right) => left.id.localeCompare(right.id))
  const items = blocker ? ordered : reconcilePolicyChecks(ordered, context.runId, input)
  const readonlyChecksExecuted = items.some(item => item.execution_point?.kind === 'SOC_READONLY' && item.execution_status !== 'not_executed')
  const verification = items.findLast(item => item.check === 'endpointVerification')?.endpoint_verification
  const result: Value = { kind: 'business-access', status: confirmed ? 'complete' : 'incomplete', conclusion: confirmed ? 'confirmed' : 'inconclusive', terminal, run_id: context.runId, diagnostic_id: context.shared.diagnostic_id ?? context.runId, generated_at: new Date().toISOString(), input, scope: context.shared.scope,
    execution_status: 'unverified', readonly_checks_executed: readonlyChecksExecuted, active_probes_executed: false,
    ...(identities ? { endpoint_identities: identities } : {}), ...(blocker ? { identity_blocker: blocker, unexecuted_checks: unexecuted } : {}),
    ...(verification ? { endpoint_verification: verification } : {}),
    ...(context.shared.diagnostic_loop?.stop_reason ? { stop_reason: context.shared.diagnostic_loop.stop_reason } : {}),
    message: blocker?.reason ?? '本稿保留冻结对象、时间分离、原子事实、候选状态和每轮判断；外层执行状态仍由受管Run回执确认，业务结论保持无法判定，不代表SOC能力不足或业务故障已确认。',
    items, item_count: items.length, causes: context.shared.causes, rounds: context.shared.rounds, raw_receipts: Object.values(context.shared.receipts),
    gaps: [...items.flatMap(item => item.gaps ?? []), ...items.filter(item => ['unknown', 'unavailable', 'failed', 'partial'].includes(item.status)).map(item => ({ check: item.check, status: item.status, reason: item.message ?? item.reason })),
      ...unexecuted],
    recommendations: [{ title: '后续复验（未执行）', message: '仅在取得真实只读能力合同、适用性、前置和预算后由用户发起新验收；不改策略、不重启、不自动处置。' }],
    recovery: '按原run_id查询已完成节点与原HTML，不重新诊断；本包不提交外部写请求。' }
  Object.assign(result, selectBusinessEvidence(result))
  result.localized_findings = localizedFindings(result)
  result.causes = assessBusinessSupport(result)
  // SOC 完整返回候选但业务身份未定：保留原始 partial 事实，统一结论不得误记为请求失败或因此升级。
  const conclusionItems = blocker && !Object.values<Value>(identities ?? {}).some(item => item.status === 'failed')
    ? items.map(item => item.check === 'unique-endpoints' && item.status === 'partial' && item.execution_status === 'completed' ? { ...item, status: 'unknown' } : item)
    : items
  const targetRead = items.findLast(item => item.check === targetConnectionCheck)
  if (targetRead) result.message = targetRead.message
  const conclusion = enrichBusinessConclusion(result, buildConclusion({ ...result, items: conclusionItems }))
  if (blocker) {
    const primary = {
      recommendationId: 'endpoint-identity', title: `先确认${blocker.sides.map(side => side === 'source' ? '源端' : '目标端').join('和')}资产身份`,
      category: '核查建议(只读)', owner: '提问方或资产台账维护方', prerequisites: ['从候选清单确认与本次业务连接相符的资产'],
      authorization: '仅确认资产选择；不变更配置或探测', risk: '不得按候选顺序自动选择',
      completionCriteria: '为未确认端提供与原 IP 相符的 assetId', verificationMethod: '按已确认 IP 和 assetId 发起新的只读排查，再看依赖检查的实际回执',
      state: 'PENDING', stateLabel: 'PENDING(待处理)',
    }
    const partial = conclusion.partialFailures
    partial.notExecuted = [...new Set([...partial.notExecuted, ...unexecuted.map(item => item.check)])]
    conclusion.primaryRecommendation = primary
    conclusion.followupRecommendations = []
    conclusion.recommendationLifecycle = [{ recommendationId: primary.recommendationId, state: primary.state, stateLabel: primary.stateLabel }]
    conclusion.verificationMethod = primary.verificationMethod
    result.recommendations = [{ ...primary, message: blocker.reason }]
    result.recovery = `${primary.verificationMethod}；原 Run 仍可回读，不改变本次冻结范围。`
  }
  return { ...result, unified_conclusion: conclusion }
}
const artifacts = faultReportArtifacts

export function create(soc: Soc) {
  async function read(alias: string, operation: string, args: Value, config: Value, context: Context, receipts: Value[], receiptOffset = 0, attempt = 0): Promise<Value> {
    const serverId = config.connections[alias], started_at = new Date().toISOString()
    const id = `${context.nodeId}:round:${context.shared.diagnostic_loop?.round ?? 0}:receipt:${receiptOffset + receipts.length + 1}`
    let raw: any, attempted = false
    try {
      if (!serverId) throw new Error(`未绑定只读连接：${alias}`)
      if (context.shared.diagnostic_loop?.denied_sources?.includes(serverId)) throw new Error('本次已收到该 SOC 来源的拒绝，保留原错误。')
      if (!(allowedReads as Value)[alias]?.includes(operation)) throw new Error('动作不在本次冻结只读能力中')
      if (operation === devicePolicyRead.operation && serverId !== devicePolicyRead.serverId
        || operation === targetConnectionRead.operation && serverId !== targetConnectionRead.serverId
        || [targetConnectionIdentity.sources, targetConnectionIdentity.resolve].some(op => op === operation) && serverId !== targetConnectionIdentity.serverId
        || alias === sourceTcpAction.discovery.alias && serverId !== sourceTcpAction.serverId) {
        throw new Error(`该操作不允许切换到其他来源连接：${operation}`)
      }
      if (context.shared.request_count >= policy.request_limit) throw new Error('本Run只读请求预算已到限；保留已取得事实和未覆盖缺口')
      raw = await context.call(() => {
        if (context.shared.request_count >= policy.request_limit) throw new Error('本Run只读请求预算已到限')
        context.shared.request_count++; attempted = true
        return soc(serverId, operation, args, AbortSignal.any([context.signal, AbortSignal.timeout(30_000)]), context.shared.connection_fingerprints[serverId])
      })
      const value = unpack(raw)
      if (value.data != null && unusable(value) && ['get_reachability_path_by_ip', 'get_graph_path_query',
        'get_reachability_acl_hit', targetPortRead.operation, 'get_soc_asset_by_asset_id'].includes(operation)) {
        throw new Error('SOC 返回的查询结果不完整、已过期或不可用。')
      }
      const networkObserver = args.body?.filters?.['ocsf.device.ip']?.[0] !== args.body?.filters?.['ocsf.dst_endpoint.ip']?.[0]
      const receiptBody = operation === targetConnectionRead.operation ? networkObserver ? secPathEventReceipt(value) : targetConnectionReceipt(value)
        : operation === sourceTcpAction.discovery.definitions ? rows(value).filter(item => item?.actionKey === sourceTcpAction.actionKey)
        : operation === sourceTcpAction.discovery.candidates ? rows(value).filter(item => item?.ip === context.shared.input.source.ip)
        : raw
      receipts.push({ id, serverId, operation, attempted, response_received: raw !== undefined, arguments: args, started_at, finished_at: new Date().toISOString(),
        raw: redact(receiptBody),
        request_id: value.requestId ?? value.traceId ?? null, execution_id: value.executionId ?? null })
      recordProgress(context, { status: 'running', result: { kind: 'fault-evidence', items: [], raw_receipts: receipts } })
      return value
    } catch (error: any) {
      if (error?.persistenceFailure) throw error
      context.signal.throwIfAborted()
      const pending = preparingAlert(operation, raw, attempt)
      if (pending && context.shared.request_count < policy.request_limit) {
        receipts.push({ id, serverId, operation, attempted, response_received: true, arguments: args, started_at,
          finished_at: new Date().toISOString(), raw: redact(raw), preparing: true, retry_after_ms: pending.delay })
        recordProgress(context, { status: 'running', result: { kind: 'fault-evidence', items: [], raw_receipts: receipts } })
        await pending.wait(context.signal)
        return read(alias, operation, args, config, context, receipts, receiptOffset, attempt + 1)
      }
      const httpStatus = (raw ?? error.receipt)?._meta?.['io.deepseek.dsh/openapi-response']?.status
      const mcpStatus = error.status ?? error.statusCode
      let upstream = raw?.structuredContent ?? raw
      if (!raw?.structuredContent && Array.isArray(raw?.content)) {
        try { upstream = JSON.parse(raw.content.filter((item: Value) => item.type === 'text').map((item: Value) => item.text).join('\n')) }
        catch { /* 保留原始 MCP 响应及已知 HTTP 状态；不将不可解析内容当无记录。 */ }
      }
      const upstreamCode = upstream?.error?.code ?? upstream?.code ?? error.code
      const upstreamError = upstream?.error?.message ?? upstream?.msg ?? upstream?.message
      const reason = String(error?.message ?? error)
      const message = typeof upstreamError === 'string' && upstreamError.trim() && !reason.includes(upstreamError)
        ? `${reason}：${upstreamError}` : reason
      receipts.push({ id, serverId, operation, attempted, response_received: raw !== undefined, arguments: args, started_at, finished_at: new Date().toISOString(),
        raw: redact(error.receipt ?? raw ?? null), error: redact(message),
        stage: error.stage ?? (raw !== undefined ? (error instanceof SyntaxError ? 'parse' : 'upstream') : attempted ? 'dispatch' : 'precondition'),
        error_code: typeof upstreamCode === 'string' || typeof upstreamCode === 'number' ? redact(upstreamCode) : null,
        http_status: Number.isInteger(httpStatus) ? httpStatus : null, mcp_status: Number.isInteger(mcpStatus) ? mcpStatus : null,
        request_id: upstream?.requestId ?? upstream?.traceId ?? null, execution_id: null })
      recordProgress(context, { status: 'running', result: { kind: 'fault-evidence', items: [], raw_receipts: receipts } })
      throw error
    }
  }
  async function devicePolicies(devices: Value[], connection: Value, config: Value, context: Context, receipts: Value[]) {
    if (config.connections[devicePolicyRead.alias] !== devicePolicyRead.serverId) return []
    const checks: Value[] = []
    for (const device of devices.slice(0, 4)) {
      const under = (label: string, message: string, extra: Value = {}) => checks.push({
        object: label, deviceId: device.id, status: 'unknown', message, ...extra,
      })
      let label = device.name || device.ip || device.id
      try {
        const id = Number(device.id)
        const byIp = !assetId(id) && isIP(device.ip ?? '')
        const data = assetId(id)
          ? (await read('master', 'get_soc_asset_by_asset_id', { assetId: id }, config, context, receipts)).data
          : byIp ? rows(await read('master', 'list_soc_asset', { ip: device.ip, assetType: 'firewall', pageNum: 1, pageSize: 10 }, config, context, receipts)) : []
        const assets = (Array.isArray(data) ? data : [data]).filter(asset => asset && assetType(asset) === 'firewall'
          && assetId(asset.assetId) && (byIp ? asset.ip === device.ip : asset.assetId === id))
        if (assets.length !== 1 || String(assets[0].vendor).toLowerCase() !== 'h3c') continue
        const firewall = assets[0]
        label = [firewall.hostname || device.name || '防火墙', firewall.ip && `（${firewall.ip}）`].filter(Boolean).join('')
        const reply = await read(devicePolicyRead.alias, devicePolicyRead.operation, { schemaName: 'acl_policy', sourceAssetId: firewall.assetId,
          srcIp: connection.srcIp, dstIp: connection.dstIp, pageNum: 1, pageSize: 50 }, config, context, receipts)
        const matched = secPathRules(reply.data, firewall, connection)
        if (!matched.length) {
          under(label, '所查设备快照中未取得匹配本次连接的已启用拒绝规则。')
          continue
        }
        let log: Value | undefined, logError: string | undefined
        const time = context.shared.scope.time
        const query = secPathLogQuery(firewall, connection, time.query_window ?? time.initial_log_window)
        if (query && config.connections.event === targetConnectionRead.serverId) {
          try {
            log = (await read(targetConnectionRead.alias, targetConnectionRead.operation, query, config, context, receipts)).data
          } catch (error: any) {
            if (error?.persistenceFailure) throw error
            context.signal.throwIfAborted()
            logError = redact(String(error?.message ?? error))
          }
        }
        for (const rule of matched) {
          const hit = log && query && secPathObservation(log, firewall, connection, query, rule)
          const logState = hit ? 'matched' : logError ? 'failed'
            : log?.complete === true && log.cursor === null && !log.nextCursor && log.truncated !== true && Array.isArray(log.observations) ? 'no_match'
              : log ? 'partial' : 'unavailable'
          const prefix = `已启用的第 ${rule.ruleId} 号规则 ${rule.ruleName} 的拒绝条件匹配本次连接。`
          const logResult = { matched: 'SOC 收集的日志中有相关拦截记录，仍需核对是否对应原请求。',
            no_match: 'SOC 收集的日志中没找到这条规则拦截原请求的记录。',
            partial: 'SOC 返回的防火墙日志范围不全。',
            failed: `SOC 防火墙日志查询失败。${logError ?? ''}`, unavailable: '本次可核对规则配置。' }[logState]
          under(label, prefix + logResult, { ruleId: rule.ruleId, ruleName: rule.ruleName, firewallIp: firewall.ip,
            verdict: hit ? 'DENY_OBSERVED' : 'CONFIGURED_DENY',
            // 当前 H3C 候选流程只读取 SOC 已采集事件，没有独立的设备日志连接。
            log_check: { source: 'SOC', origin: 'original', state: logState, independent_state: 'unavailable',
              ...(query && { from: new Date(query.body.from).toISOString(), to: new Date(query.body.to).toISOString() }),
              ...(logError && { reason: logError }) },
            ...(hit && { event: hit }) })
        }
      } catch (error: any) {
        if (error?.persistenceFailure) throw error
        context.signal.throwIfAborted()
        under(label, `设备策略快照查询失败：${error.message}`)
      }
    }
    return checks
  }
  async function observeTargetConnection(config: Value, context: Context) {
    const plan = targetConnectionPlan(context.shared), receipts: Value[] = []
    const save = (status: string, status_detail: string, message: string, fields: Value = {}) => store(context, targetConnectionCheck, status, {
      title: toolPoolV1.checks.targetConnection.title, status_detail, message, atoms: [],
      target_connection: { association: 'UNVERIFIED', observations: [] }, ...fields,
      gaps: [{ status: status_detail, reason: message }, ...(fields.gaps ?? [])],
    }, receipts)
    if (!plan.ready) return save('not_checked', 'NOT_ELIGIBLE', plan.reason)
    if (config.connections?.event !== targetConnectionRead.serverId || config.connections?.master !== targetConnectionIdentity.serverId) {
      return save('not_checked', 'BINDING_UNAVAILABLE', '本版本未绑定已核 SOC 事件/资产来源连接，未读取目标 TCP 记录。')
    }
    // 与 Run 的既有尝试登记独立防重；同一冻结范围未知执行不得重发。三个请求共同计入原预算。
    const previous = Object.values<Value>(context.shared.receipts).some(r => {
      if (r.operation !== targetConnectionRead.operation || !r.attempted) return false
      // A prior firewall search observes a different device. Unknown legacy attempts stay protected.
      const body = r.arguments?.body, observers = body?.filters?.['ocsf.device.ip']
      if (Array.isArray(observers) && observers.length === 1 && isIP(observers[0]) && observers[0] !== plan.target.ip) return false
      if (!body?.filters || !Number.isFinite(body.from) || !Number.isFinite(body.to)) return true
      const current = plan.args.body
      return body.from === current.from && body.to === current.to && body.classUid === current.classUid
        && Object.keys(current.filters).every(key => JSON.stringify(body.filters[key]) === JSON.stringify(current.filters[key]))
    })
    if (previous || context.shared.diagnostic_loop?.staged?.some((row: Value) => row.fact.check === targetConnectionCheck)) {
      return save('not_checked', 'ALREADY_ATTEMPTED', '同次排查已尝试目标侧检查，不自动重发。')
    }
    if (context.shared.request_count + 2 + targetConnectionRead.maxReads > policy.request_limit) {
      return save('not_checked', 'BUDGET_LIMIT', '剩余只读预算不足以完成目标资产来源、单页事件和采集身份校验，未发送请求。')
    }
    const { window } = plan
    const { alias: identityAlias, sources, resolve } = targetConnectionIdentity
    const label = `${plan.target.ip}（资产 ${plan.target.assetId}）`
    let stage = sources as string
    try {
      const records = await read(identityAlias, sources, { assetId: plan.target.assetId }, config, context, receipts)
      const sourceRef = targetSourceRef(records.data, plan.target.assetId)
      if (!sourceRef) return save('unknown', 'BINDING_UNAVAILABLE', `目标 ${label} 未取得唯一的 edr_agent 资产来源；未检索事件。`, { source_query_window: window })
      stage = targetConnectionRead.operation
      const reply = await read(targetConnectionRead.alias, targetConnectionRead.operation, plan.args, config, context, receipts)
      stage = 'event_projection'
      const page = targetConnectionPage(reply.data, plan)
      const pageInfo = { source_query_window: window, evidence: { returned: page.returned, complete: page.complete, rejected: page.rejected } }
      if (!page.observations.length) {
        const reasons = [...new Set(page.rejected.map(o => o.reason))].join('/')
        if (page.returned) return save('unknown', page.rejected.every(o => o.reason === 'SOURCE') ? 'SOURCE_MISMATCH' : 'OUT_OF_SCOPE',
          `目标 ${label} 查询返回 ${page.returned} 条，未通过入站事件复核（${reasons}）；不是查询空结果。`, pageInfo)
        return page.complete
          ? save('unknown', 'NO_MATCH', `目标 ${label} 在原故障窗的既有事件查询无匹配；不代表未收到或端口未监听。`, pageInfo)
          : save('unknown', 'QUERY_INCOMPLETE', `目标 ${label} 的证据页为空且上游未标记完整；不能判为无匹配。`, pageInfo)
      }
      if (!page.uniqueSource) return save('unknown', 'SOURCE_MISMATCH', `目标 ${label} 同 IP 返回多个观测来源；未按 IP 认定资产。`, pageInfo)
      const { agentId, sourceAssetId, hostname } = page.uniqueSource
      stage = resolve
      const binding = await read(identityAlias, resolve, { sourceAssetId, externalId: agentId }, config, context, receipts)
      if (!targetIdentityMatches(binding.data, plan, sourceRef, hostname)
        || page.observations.some(o => o.observer.hostname !== hostname)) {
        return save('unknown', 'SOURCE_MISMATCH', `目标 ${label} 的采集系统 ${sourceAssetId} / agent ${agentId} 未按原 IP、MAC 和来源引用绑定同一设备。`, pageInfo)
      }
      const observations = page.observations.map(o => ({ ...o, observer: { ...o.observer, assetId: plan.target.assetId, sourceRef } }))
      const first = observations[0]!, last = observations.at(-1)!, shown = last
      const summary = `目标 ${label} 的 ${shown.process.name}（PID ${shown.process.pid}）由 Sysmon 观测到 ${observations.length} 条入站 TCP 事件：${first.observedAt}${last !== first ? ` 至 ${last.observedAt}` : ''}；例如 ${shown.observedAt} ${shown.sourceIp}:${shown.sourcePort} → ${shown.targetIp}:${shown.port}/TCP。`
      const boundary = plan.candidate ? '存在 NAT/VIP 或地址归属不明，该后端已绑定的观察只作为原连接候选。' : '仅证明对应目标进程观测到所列连接。'
      return save(plan.candidate ? 'unknown' : 'observed', plan.candidate ? 'CANDIDATE' : 'OBSERVED', `${summary}${boundary}未关联原客户端失败或同请求应用结果；没有已核的应用访问/错误日志读取入口。`, {
        ...pageInfo, ip: plan.target.ip, assetId: plan.target.assetId,
        target_connection: { association: plan.candidate ? 'CANDIDATE' : 'BOUND_OBSERVATION', observations, complete: page.complete },
        source_observations: observations.map(o => ({ observedAt: o.observedAt, source: 'Sysmon Event ID 3', id: o.id })),
        gaps: [...(!page.complete ? [{ status: 'partial_coverage', reason: 'SOC 未确认单页覆盖完整；只使用已核事件，不翻页或外推其他连接。' }] : []),
          ...(page.rejected.length ? [{ status: 'out_of_scope', reason: `${page.rejected.length} 条返回记录未通过方向、对象、时间或来源复核；仅保留为回执。` }] : []),
          { status: 'not_executed', reason: '本组合没有同请求应用访问/错误日志入口，也没有原客户端失败回执；未执行关联。' }],
      })
    } catch (error: any) {
      if (error?.persistenceFailure) throw error
      context.signal.throwIfAborted()
      const receipt = receipts.at(-1)
      const message = receipt?.error ?? redact(String(error?.message ?? error))
      if (stage === 'event_projection' && receipt && !receipt.error) {
        Object.assign(receipt, { error: message, stage: 'parse', error_code: 'UNEXPECTED_EVIDENCE_RESPONSE' })
      }
      return save(receipt?.attempted ? 'failed' : 'not_checked', 'READ_FAILED', `${stage}：${message}`, {
        source_query_window: window, ...(receipt?.attempted ? { error: message } : {}),
      })
    }
  }
  async function resolveOne(request: Value, config: Value, context: Context, receipts: Value[]) {
    const candidates = new Map<number, Value>()
    let expected: number | undefined
    for (let pageNum = 1; ; pageNum++) {
      const reply = await read('master', 'list_soc_asset', { ip: request.ip, pageNum, pageSize: 100, includeUnits: true }, config, context, receipts)
      const page = rows(reply), total = reply.total ?? reply.data?.total
      if (reply.truncated === true || reply.data?.truncated === true || !Number.isSafeInteger(total) || total < 0
        || reply.total !== undefined && reply.data?.total !== undefined && reply.total !== reply.data.total
        || expected !== undefined && expected !== total) throw new Error('资产分页截断、总数缺失或变化，未用部分候选决定对象')
      expected = total
      for (const candidate of page) {
        if (!object(candidate) || !assetId(candidate.assetId) || candidates.has(candidate.assetId)) throw new Error('资产分页含无效或重复ID，未以去重掩盖不完整分页')
        candidates.set(candidate.assetId, candidate)
      }
      if (candidates.size > total || !page.length && candidates.size < total) throw new Error('资产分页不完整')
      if (candidates.size === total) break
    }
    const matches = [...candidates.values()].filter(asset => asset.ip === request.ip).sort((a, b) => a.assetId - b.assetId)
    const exact = new Map(matches.map(asset => [asset.assetId, asset]))
    const ownership = matches.flatMap(asset => {
      const owner = exact.get(asset.hostAssetId)
      return owner && owner.assetId !== asset.assetId && endpointComponentTypes.has(assetType(asset)) && hostTypes.has(assetType(owner))
        ? [{ componentAssetId: asset.assetId, hostAssetId: owner.assetId }] : []
    })
    const folded = new Set(ownership.map(edge => edge.componentAssetId))
    // 用户显式提供 ID 时严格验证同一 IP 与 ID，不把选定组件悄悄改为宿主。
    const selectable = request.assetId === undefined ? matches.filter(asset => !folded.has(asset.assetId)) : matches
    const selected = request.assetId !== undefined ? exact.get(request.assetId) : selectable.length === 1 ? selectable[0] : undefined
    // 已用精确主地址选定资产；另有资产登记相同副地址时，目标侧观测不能按地址归并。
    const secondary_address_conflicts = [...candidates.values()].filter(asset => asset.ip !== request.ip
      && Array.isArray(asset.ips) && asset.ips.some((ip: Value) => ip?.ip === request.ip)).map(asset => asset.assetId)
    const identity = { requested: request, candidates: selectable.map(endpointCandidate), ownership,
      ...(secondary_address_conflicts.length ? { secondary_address_conflicts } : {}) }
    if (selected) return { asset: selected, identity: { ...identity, status: 'resolved', selected: endpointCandidate(selected) } }
    if (request.assetId === undefined && selectable.length > 1) return { identity: { ...identity, status: 'ambiguous', reason: `${request.ip} 匹配 ${selectable.length} 个不同的端点资产，须确认候选 assetId。` } }
    return { identity: { ...identity, status: 'not_found', reason: `资产不能精确匹配 ${request.ip}${request.assetId === undefined ? '' : `（assetId ${request.assetId}）`}。` } }
  }
  async function status(which: 'source' | 'target', config: Value, context: Context) {
    const receipts: Value[] = [], asset = context.shared.assets[which]
    try {
      const reply = await read('master', 'get_soc_asset_by_asset_id', { assetId: asset.assetId }, config, context, receipts), current = reply.data
      if (current?.assetId !== asset.assetId || current?.ip !== asset.ip) throw new Error('状态返回对象与冻结资产不一致')
      const facts = latestState(which, current, asset)
      const interfaceAtoms = !facts.conflicts.length && !current.error && current.success !== false && current.complete !== false
        ? normalizeDiagnosticAtoms(current, { objectId: `asset:${asset.assetId}`, sourceId: config.connections.master, receiptId: receipts.at(-1)!.id })
          .filter(atom => atom.predicate === `${which}-interface-state` && ['up', 'down'].includes(String(atom.value)))
        : []
      const status = facts.atoms.some(atom => atom.id === `${which}-current-probe`) ? 'observed' : 'unknown'
      return store(context, `${which}-soc-state`, status, { ...facts, atoms: [...facts.atoms, ...interfaceAtoms],
        applicability: { status: 'applicable', reason: '既有SOC资产状态查询；不推定该形态具有心跳或终端动作能力', assetType: facts.assetType, os: facts.os },
      }, receipts)
    } catch (error: any) { if (error?.persistenceFailure) throw error; context.signal.throwIfAborted(); return store(context, `${which}-soc-state`, 'failed', { assetId: asset.assetId, ip: asset.ip, message: String(error.message) }, receipts) }
  }
  async function alerts(which: 'source' | 'target', config: Value, context: Context) {
    const window = alertWindow(context.shared.scope.time)
    if (!window) return store(context, `${which}-alerts`, 'not_checked', { executed: false, gaps: [{ status: 'not_checked', reason: '没有可用的告警查询时段，设备状态仍会检查' }] })
    const { from, to } = window
    const receipts: Value[] = [], asset = context.shared.assets[which], groups: Value[] = [], members: Value[] = []
    let snapshotId: string | undefined, expected: number | undefined, expectedAlerts: number | undefined, asOf: string | undefined
    const groupKeys = new Set<string>()
    try {
      for (let pageNum = 1; ; pageNum++) {
        const reply = await read('detect', 'list_detect_alert', { req: { assetId: String(asset.assetId), from, to, pageNum, pageSize: 100, ...(snapshotId ? { snapshotId } : {}) } }, config, context, receipts)
        const page = reply.data
        if (!object(page) || !Array.isArray(page.groups) || !Number.isSafeInteger(page.totalGroups) || page.totalGroups < 0 || page.truncated !== false || typeof page.snapshotId !== 'string' || !timed(page.asOf)) throw new Error('告警缺少完整分页、快照或明确时间合同')
        if (snapshotId && snapshotId !== page.snapshotId || expected !== undefined && expected !== page.totalGroups) throw new Error('告警快照或总组数发生变化')
        if (asOf && asOf !== page.asOf) throw new Error('告警快照观测时间发生变化')
        snapshotId = page.snapshotId; expected = page.totalGroups; asOf = page.asOf
        if (!Number.isSafeInteger(page.totalAlerts) || page.totalAlerts < 0 || expectedAlerts !== undefined && expectedAlerts !== page.totalAlerts) throw new Error('告警总条数缺失或变化')
        expectedAlerts = page.totalAlerts
        for (const group of page.groups) {
          if (typeof group.groupKey !== 'string' || groupKeys.has(group.groupKey)) throw new Error('告警组缺少唯一groupKey，未猜字段或去重')
          groupKeys.add(group.groupKey); groups.push(group)
        }
        if (groups.length > expected || !page.groups.length && groups.length < expected) throw new Error('告警组分页未完整返回')
        if (groups.length === expected) break
      }
      let memberCount = 0
      for (const group of groups) {
        const collected: any[] = [], seenCursors = new Set<string>(), seenMembers = new Set<string>()
        const memberRecord = { groupKey: group.groupKey, items: collected, complete: false }
        members.push(memberRecord)
        let cursor: string | undefined, total: number | undefined
        for (let pageNum = 1; ; pageNum++) {
          const reply = await read('detect', 'get_detect_alert_group_members', { req: { assetId: String(asset.assetId), from, to, snapshotId, groupKey: group.groupKey, pageNum, pageSize: 100, ...(cursor ? { cursor } : {}) } }, config, context, receipts)
          const page = reply.data
          if (!object(page) || page.truncated === true || page.snapshotId !== undefined && page.snapshotId !== snapshotId || page.groupKey !== undefined && page.groupKey !== group.groupKey) throw new Error('告警成员返回截断、错组或快照变化')
          // 只接受明确且不冲突的结构化列表；无法核清输出合同就保留partial，不猜成空结果。
          const listFields = ['items', 'members', 'rows', 'records'].filter(key => Array.isArray(page[key]))
          if (listFields.length !== 1) throw new Error('告警成员列表合同未知或歧义；原回执已保存，未宣称成员完整')
          const list = page[listFields[0]], pageTotal = page.total ?? page.totalAlerts
          if (pageTotal !== undefined) {
            if (!Number.isSafeInteger(pageTotal) || pageTotal < 0 || total !== undefined && total !== pageTotal) throw new Error('告警成员总数无效或变化')
            total = pageTotal
          }
          for (const member of list) {
            const key = typeof member.alertId === 'string' || Number.isSafeInteger(member.alertId) ? `alert:${member.alertId}` : typeof member.id === 'string' || Number.isSafeInteger(member.id) ? `id:${member.id}` : JSON.stringify(member)
            if (seenMembers.has(key)) throw new Error('告警成员跨页重复，未以去重掩盖分页异常')
            seenMembers.add(key); collected.push(member)
          }
          if (total !== undefined && collected.length > total) throw new Error('告警成员条数超过声明总数')
          if (Object.hasOwn(page, 'nextCursor')) {
            const next = page.nextCursor
            if (next !== null && next !== '' && next !== undefined) {
              if (typeof next !== 'string' || !list.length || seenCursors.has(next)) throw new Error('告警成员游标无效、重复或未推进')
              seenCursors.add(next); cursor = next; continue
            }
            if (total !== undefined && collected.length !== total) throw new Error('告警成员游标提前结束，未完整返回')
            break
          }
          if (total === undefined) throw new Error('告警成员没有可核终止游标或总数，不将首页当完整结果')
          if (collected.length === total) break
          if (!list.length) throw new Error('告警成员分页提前为空，未完整返回')
        }
        memberRecord.complete = true; memberCount += collected.length
      }
      if (memberCount !== expectedAlerts) throw new Error('完整组成员数与快照总告警数不一致，保留覆盖缺口')
      return store(context, `${which}-alerts`, 'observed', { assetId: asset.assetId, ip: asset.ip, snapshotId, asOf, totalGroups: expected, totalAlerts: expectedAlerts, groups, groupMemberResponses: members, member_count: memberCount,
        from, to, message: groups.length ? '已查完整时段的告警。是否与本次故障有关，需结合连接证据核实。' : '所查时段内未查到该设备的告警。' }, receipts)
    } catch (error: any) { if (error?.persistenceFailure) throw error; context.signal.throwIfAborted(); return store(context, `${which}-alerts`, 'partial', { assetId: asset.assetId, ip: asset.ip, snapshotId: snapshotId ?? null, groups, groupMemberResponses: members, totalGroups: expected ?? null, totalAlerts: expectedAlerts ?? null, message: String(error.message) }, receipts) }
  }
  function summary(input: Value, _config: Value, context: Context) {
    const values = input.values ?? input.items
    const names = Array.isArray(values) ? values.map((item: Value) => item.branch) : []
    const validThree = names.length === branchItems.length && new Set(names).size === branchItems.length && names.every(name => branchItems.includes(name))
    const validSix = names.length === optionalBranchItems.length && new Set(names).size === optionalBranchItems.length && names.every(name => optionalBranchItems.includes(name))
    if (!validThree && !validSix) throw new Error('原生独立分支终结缺项或重复')
    return { ...report(context.shared.input, context, 'evidence-summary'), branches: values }
  }
  function decide(which: 'source' | 'target', fact: Value, context: Context) {
    const asset = context.shared.assets[which]
    const applicability = { assetId: asset.assetId, ip: asset.ip, assetType: asset.assetType ?? null, os: asset.os ?? asset.osType ?? null,
      status: fact.status === 'failed' ? 'unavailable' : 'applicable', reason: '仅选择现有SOC资产告警数据，不要求终端OS动作；OS/采集绑定未知时不授权终端执行' }
    const more = !!alertWindow(context.shared.scope.time) && !['failed', 'partial', 'unavailable'].includes(fact.status) && context.shared.request_count < policy.request_limit
    const decision = { continue: more, branch: which, evidence_ids: [fact.id], applicability,
      next_check: more ? `${which}-alerts` : null,
      reason: more ? 'SOC状态不足以区分当前异常；读取同对象固定窗口已有告警，区分是否存在相关观测，不视为必查清单' : '状态取证失败或预算耗尽，缺少有效前置；不绕过停点另取底层证据' }
    context.shared.rounds.push({ id: `round-${context.shared.rounds.length + 1}`, node_id: context.nodeId, facts: Object.keys(context.shared.facts), causes: structuredClone(context.shared.causes), ...decision })
    recordProgress(context, { status: 'completed', result: { kind: 'fault-decision', items: [], ...decision } })
    return decision
  }
  function assess(fact: Value, context: Context, branch: string) {
    const decision = { branch, continue: false, evidence_ids: [fact.id], next_check: null,
      reason: '本稿尚未实现依据候选状态选取监听/服务/绑定等后继；目录核对受阻，不能认定这些能力不存在。本分支以未实现范围停止，不声称设计验收通过，不自动探测或处置' }
    context.shared.rounds.push({ id: `round-${context.shared.rounds.length + 1}`, node_id: context.nodeId, facts: Object.keys(context.shared.facts), causes: structuredClone(context.shared.causes), ...decision })
    recordProgress(context, { status: 'completed', result: { kind: 'fault-decision', items: [], ...decision } })
    return decision
  }
  const finish = (name: string) => (_input: Value, _config: Value, context: Context) => report(context.shared.input, context, name)
  const workflow = {
    inputSchema,
    connections: (config: Value) => [...new Set<string>(Object.values(config.connections))],
    prepare(input: Value, config: Value) {
      if (!isIP(input.source?.ip ?? '') || !isIP(input.target?.ip ?? '') || !['tcp', 'udp'].includes(input.protocol) || !Number.isSafeInteger(input.port) || input.port < 1 || input.port > 65535) throw new Error('必须提供已确认的源/目标IP、协议和单个端口；缺DNS不猜IP')
      if (input.sourcePort !== undefined && (!Number.isSafeInteger(input.sourcePort) || input.sourcePort < 1 || input.sourcePort > 65535)) throw new Error('可选源端口须为 1–65535 的整数')
      const requestedTime = diagnosticTime(input)
      const time = config.options?.lookupRecent === true && input.protocol === 'tcp' && !requestedTime.query_window ? {
        ...requestedTime, initial_log_window: {
          from: new Date(Date.parse(requestedTime.observation_requested_at) - 10 * 60_000).toISOString(),
          to: requestedTime.observation_requested_at,
        },
      } : requestedTime
      return { input: structuredClone(input), scope: { time, tool_pool_version: toolPoolV1.version, requested: structuredClone(input), frozen_at: new Date().toISOString(), source: structuredClone(input.source), target: structuredClone(input.target), protocol: input.protocol, port: input.port, from: input.from, to: input.to, playbook: 'soc-existing-business-access', policy, allowed_reads: allowedReads, candidate_states: causeStates }, assets: {}, facts: {}, receipts: {}, evidence_sequence: 0, request_count: 0, diagnostic_loop: { round: 0, round_limit: 24, attempts: {}, pending: null, stop_reason: null }, rounds: [], causes: causeDefinitions.map(([id, title]) => ({ id, title, status: 'unknown', support: { evidence_ids: [] }, refutation: { evidence_ids: [] } })), connection_fingerprints: Object.fromEntries(Object.values<string>(config.connections).map(id => [id, soc.fingerprint?.(id)])) }
    },
    artifacts,
    components: {
      async resolve(input: Value, config: Value, context: Context) {
        const receipts: Value[] = []
        try {
          // 同一节点顺序限定两次对象解析，不做全库枚举，不跨Run复用结果。
          const frozen = context.shared.input
          // 两端各自独立核验：一端未匹配只保留自身 unknown，不阻断另一端已唯一对象的只读检查。
          const attempt = async (selector: Value): Promise<{ asset?: Value; identity: Value }> => {
            try { return await resolveOne(selector, config, context, receipts) }
            catch (error: any) {
              if (error?.persistenceFailure) throw error
              context.signal.throwIfAborted()
              return { identity: { requested: selector, status: 'failed', reason: redact(String(error?.message ?? error)), candidates: [], ownership: [] } }
            }
          }
          const source = await attempt(frozen.source), target = await attempt(frozen.target)
          context.shared.assets = { ...(source.asset ? { source: source.asset } : {}), ...(target.asset ? { target: target.asset } : {}) }
          const resolved = { source: Boolean(source.asset), target: Boolean(target.asset) }
          for (const [side, asset] of Object.entries(context.shared.assets)) context.shared.scope[side] = { assetId: asset.assetId, ip: asset.ip }
          const ready = resolved.source || resolved.target
          const endpointIdentities = { source: source.identity, target: target.identity }
          const blocker = identityBlocker(endpointIdentities)
          const gaps = Object.entries(endpointIdentities).filter(([, identity]) => identity.status !== 'resolved')
            .map(([side, identity]) => ({ check: 'unique-endpoints', side, status: identity.status === 'failed' ? 'failed' : 'unknown', reason: identity.reason }))
          store(context, 'unique-endpoints', ready ? (resolved.source && resolved.target ? 'observed' : 'partial') : 'unknown', {
            ...(source.asset ? { source: endpointCandidate(source.asset) } : {}),
            ...(target.asset ? { target: endpointCandidate(target.asset) } : {}),
            identity: { source: resolved.source ? 'resolved' : 'unknown', target: resolved.target ? 'resolved' : 'unknown' },
            endpoint_identities: endpointIdentities, ...(blocker ? { identity_blocker: blocker } : {}),
            message: resolved.source && resolved.target ? '源、目标已由完整限定候选唯一解析。' : blocker?.reason
              ?? (ready ? '仅一侧唯一解析；另一侧身份未定，后续只执行不依赖该侧的前置检查。' : '两端均未唯一解析；依赖检查未执行。'),
            gaps }, receipts)
          return { ready, playbook: 'soc-existing-business-access', scope: context.shared.scope, identity: resolved, endpoint_identities: redact(endpointIdentities) }
        } catch (error: any) { if (error?.persistenceFailure) throw error; context.signal.throwIfAborted(); store(context, 'unique-endpoints', 'unknown', { message: String(error.message) }, receipts); return { ready: false, items: [] } }
      },
      reassessSource: (input: Value, _config: Value, context: Context) => decide('source', input, context),
      reassessTarget: (input: Value, _config: Value, context: Context) => decide('target', input, context),
      assessSourceAlerts: (input: Value, _config: Value, context: Context) => assess(input, context, 'source'),
      assessTargetAlerts: (input: Value, _config: Value, context: Context) => assess(input, context, 'target'),
      assessPath: (input: Value, _config: Value, context: Context) => assess(input, context, 'path'),
      sourceState: (_input: Value, config: Value, context: Context) => status('source', config, context),
      targetState: (_input: Value, config: Value, context: Context) => status('target', config, context),
      sourceAlerts: (_input: Value, config: Value, context: Context) => alerts('source', config, context),
      targetAlerts: (_input: Value, config: Value, context: Context) => alerts('target', config, context),
      sourceTcp: (_input: Value, _config: Value, context: Context) => {
        const fact = store(context, 'source-tcp', 'unavailable', { status: 'unavailable', route: 'UNKNOWN', message: '未取得受控TCP主动探测能力；本次不发起主动连接或探测。', gaps: [{ status: 'not_executed', reason: '主动探测不在当前只读能力合同内' }] })
        return { route: 'UNKNOWN', fact }
      },
      unavailable: (input: Value) => input,
      branchResult(input: Value, _config: Value, context: Context) {
        if (!acceptedBranchItems.has(input.branch)) throw new Error('分支终态不属于冻结检查项')
        return { branch: input.branch, terminal: context.nodeId, value: input.value }
      },
      summary,
      async path(_input: Value, config: Value, context: Context) {
        const receipts: Value[] = [], frozen = context.shared.input
        const input = { ...frozen, from: frozen.from ?? context.shared.scope.time.initial_log_window?.from,
          source: context.shared.assets.source ?? frozen.source, target: context.shared.assets.target ?? frozen.target }
        const denied = () => {
          const receipt = receipts.at(-1)
          return [receipt?.http_status, receipt?.error_code, receipt?.error].some(value =>
            /(?:\b40[13]\b|forbidden|unauthorized|权限拒绝)/iu.test(String(value)))
        }
        const endpoints = { srcIp: input.source.ip, dstIp: input.target.ip }
        const connection = { ...endpoints, port: input.port, protocol: input.protocol }
        try {
          let facts: Value
          try {
            const route = await read('graph', 'get_reachability_path_by_ip', endpoints, config, context, receipts)
            facts = pathFacts(route.data, input, receipts.at(-1))
          } catch (error: any) {
            if (error?.persistenceFailure) throw error
            context.signal.throwIfAborted()
            facts = pathFacts({}, input)
            facts.gaps.push({ reason: `配置路径读取失败：${error.message}` })
            if (denied()) return store(context, 'configuration-path', 'failed', facts, receipts)
          }
          if (!facts.business_path.complete || facts.link_checks.some((row: Value) => row.status === 'unknown')) {
            try {
              const exact = await read('graph', 'get_graph_path_query', { ...connection, includeNetworkPath: true }, config, context, receipts)
              const matched = pathFacts(exact.data, input, receipts.at(-1))
              const candidate = candidateNetworkPath(exact.data, input)
              facts = combinePathFacts(facts, matched, exact.data, input)
              if (candidate) {
                facts.candidate_path = candidate
                facts.gaps.push(...candidate.gaps)
              }
            } catch (error: any) {
              if (error?.persistenceFailure) throw error
              context.signal.throwIfAborted()
              facts.gaps.push({ reason: `精确连接路径读取失败：${error.message}` })
              if (denied() || !facts.business_path.complete) return store(context, 'configuration-path', 'partial', facts, receipts)
            }
          }
          // A later ACL read can fail independently of the path receipts.
          const selector = (asset: Value) => ({ ip: asset.ip, ...(assetId(asset.assetId) && { assetId: asset.assetId }) })
          if (facts.business_path.complete || facts.candidate_path) facts.path_scope = {
            source: selector(input.source), target: selector(input.target),
            receipt_ids: receipts.filter(row => row.response_received && !row.error).map(row => row.id),
          }
          const ordered = facts.business_path.complete
          const devices = ordered ? facts.devices : facts.candidate_path?.devices ?? []
          if (devices.length) {
            const key = ordered ? 'policy_checks' : 'candidate_policy_checks'
            const policies = async () => {
              const checked = (facts[key] ?? []) as Value[]
              const fallback = await devicePolicies(devices.filter((device: Value) =>
                (ordered || facts.candidate_path?.firewall_ids?.includes(device.id))
                && !checked.some(row => row.deviceId === device.id && row.status !== 'unknown')),
              { ...connection, sourcePort: frozen.sourcePort }, config, context, receipts)
              if (fallback.length) facts[key] = [...checked.filter(row => !fallback.some(item => item.deviceId === row.deviceId)), ...fallback]
            }
            try {
              const acl = await read('graph', 'get_reachability_acl_hit', { ...connection, devices: devices.map((device: Value) => device.id).join(',') }, config, context, receipts)
              const policies = policyFacts(acl.data, devices, input, facts.link_checks, ordered ? 'ordered' : 'candidate', receipts.at(-1))
              facts = { ...facts, ...(ordered ? { policy_checks: policies.policy_checks, atoms: [...facts.atoms, ...policies.atoms] }
                : { candidate_policy_checks: policies.policy_checks }), gaps: [...facts.gaps, ...policies.gaps] }
            } catch (error: any) {
              if (error?.persistenceFailure) throw error
              context.signal.throwIfAborted()
              facts.gaps.push({ reason: `逐设备策略读取失败：${error.message}` })
              await policies()
              return store(context, 'configuration-path', 'partial', facts, receipts)
            }
            await policies()
          }
          const configured = [...(facts.policy_checks ?? []), ...(facts.candidate_policy_checks ?? [])]
            .some(row => ['CONFIGURED_DENY', 'DENY_OBSERVED'].includes(row.verdict))
          const partial = receipts.some(receipt => receipt.error)
          return store(context, 'configuration-path', partial ? 'partial' : ordered || facts.candidate_path ? 'observed' : 'unknown', facts, receipts,
            configured ? 'completed' : undefined)
        } catch (error: any) {
          if (error?.persistenceFailure) throw error
          context.signal.throwIfAborted()
          return store(context, 'configuration-path', 'failed', { message: String(error.message) }, receipts)
        }
      },
      blockedResult: finish('identity-blocked'),
      loopFinalReport: (input: Value, _config: Value, context: Context) => report(context.shared.input, context, input.terminal),
      async endpointVerification(_input: Value, config: Value, context: Context) {
        const shared = context.shared, request = shared.input
        const { alias, definitions, candidates } = sourceTcpAction.discovery
        const receipts: Value[] = []
        const sourceId = shared.assets.source?.ip === request.source.ip && assetId(shared.assets.source.assetId)
          ? shared.assets.source.assetId : undefined
        const source = { ip: request.source.ip, provider: 'SOC', action: sourceTcpAction.actionKey,
          ...(sourceId && { assetId: sourceId }),
          status: 'ENDPOINT_UNVERIFIED', reason: '原客户端身份未唯一核实。' }
        const target = { ip: request.target.ip, status: 'LOCAL_BINDING_CHECK', provider: localTargetListener.source,
          reason: '按本次目标和端口查询现有 SOC 监听证据。实例承接目标地址时还可读取本机监听；其他情况下以实际取得的目标回执为准。' }
        if (!endpointVerificationNeeded(shared)) return store(context, 'endpointVerification', 'not_checked', { message: '当前证据未触发端点补证。' })
        const identity = endpointIdentities(Object.values<Value>(shared.facts))?.source
        const exactAddress = addressOnlyEvidence(identity, request.source)
        if (sourceId || exactAddress) {
          try {
            const actions = rows(await read(alias, definitions, {}, config, context, receipts))
              .filter(item => item?.actionKey === sourceTcpAction.actionKey)
            const action = actions.length === 1 ? actions[0] : null
            if (action?.enabled !== true || action.agentExecutable !== true || action.execKind !== 'DEVICE_DISPATCH'
              || action.simulated != null && action.simulated !== false || action.delFlag != null && ![0, '0'].includes(action.delFlag)) {
              Object.assign(source, { status: 'NO_REGISTERED_PROVIDER', reason: '未找到唯一启用且允许智能体调用的 SOC 源端 TCP 动作。' })
            } else {
              const matches = rows(await read(alias, candidates, { actionKey: sourceTcpAction.actionKey }, config, context, receipts))
                .filter(item => item?.mode === 'device' && item.ip === source.ip && typeof item.value === 'string' && item.value.trim())
              const assetMismatch = sourceId && matches.length === 1 && matches[0].assetId != null
                && ![sourceId, String(sourceId)].includes(matches[0].assetId)
              if (assetMismatch) {
                Object.assign(source, { status: 'AMBIGUOUS_DEVICE', reason: '探测候选与源设备的 IP 相同，但资产编号不一致。' })
              } else if (matches.length === 1) {
                Object.assign(source, { status: 'AUTHORIZATION_REQUIRED', reason: 'SOC 动作候选与原客户端唯一匹配，可按单端口探测授权办理。' })
              } else if (matches.length > 1) {
                Object.assign(source, { status: 'AMBIGUOUS_DEVICE', reason: '动作目录中存在多个匹配原客户端的执行点。' })
              } else {
                Object.assign(source, { status: 'NO_ELIGIBLE_DEVICE', reason: '原客户端不在 SOC 动作的合格候选中。' })
              }
            }
          } catch (error: any) {
            if (error?.persistenceFailure) throw error
            context.signal.throwIfAborted()
            Object.assign(source, { status: 'DISCOVERY_FAILED', reason: '源端能力目录查询失败。' })
          }
        }
        const blockers = [source, target].map(item => ({ status: 'not_executed', reason: item.reason }))
        return store(context, 'endpointVerification', 'unknown', {
          endpoint_verification: { source, target },
          message: receipts.find(receipt => receipt.error)?.error ?? '已核对当前端点验证能力。',
          gaps: blockers,
        }, receipts)
      },
      async availability(_input: Value, config: Value, context: Context) {
        const dependency=config.options?.fixedDependencies?.find((item:Value)=>item.compositionId==='troubleshooting-device-offline')
        const side = availabilitySide(context.shared, _input.check !== 'availability')
        const source = side === 'source', selected = side && context.shared.assets[side]
        if(!dependency || !(context as any).composition) return store(context,'fixed-availability','unavailable',{
          ...(side && { assetId: selected.assetId, ip: context.shared.scope[side].ip }),
          gaps:['未声明固定可用性依赖或公开执行合同未装载']})
        if (!side || !assetId(selected?.assetId)) return store(context,'fixed-availability','unavailable',{gaps:['未取得唯一冻结资产，不能调用设备可用性诊断']})
        const asset={ip:context.shared.scope[side].ip,assetId:selected.assetId}
        let result: Value
        try {
          result = await (context as any).composition(dependency, { asset,
            ...(context.shared.input.from ? { from: context.shared.input.from, to: context.shared.input.to } : {}) })
          if (!object(result) || typeof result.run_id !== 'string' || !result.run_id) throw new Error('子诊断未返回可核的运行标识')
        } catch (error: any) {
          if (error?.persistenceFailure) throw error
          context.signal.throwIfAborted()
          const reason = redact(String(error?.message ?? error)).slice(0, 800)
          context.shared.diagnostic_loop.offline_reuse = { ...dependency, status: 'failed', cause: source ? 'source-abnormal' : 'target-offline' }
          return store(context, 'fixed-availability', 'unknown', { fixed_dependency: dependency, ...asset,
            message: '设备可用性诊断未取得结果。', gaps: [{ status: 'unknown', reason }] }, [], 'unknown')
        }
        // 只把子诊断中同目标、带来源和观测时间的SOC状态原子并入父候选；子原因不直接成为访问根因。
        const target=source?context.shared.assets.source:context.shared.assets.target, cause=source?'source-abnormal':'target-offline'
        const objectId=`asset:${target?.assetId}`
        const { items: childItems, ...childSummary } = result
        const childAtoms = (Array.isArray(childItems) ? childItems : []).flatMap((item:Value) =>
          (!item.run_id || item.run_id === result.run_id) && Array.isArray(item.atoms) ? item.atoms : [])
        const atoms=childAtoms.filter((atom: Value) => atom?.object_id === objectId && atom.predicate === 'soc-online'
          && typeof atom.value === 'boolean' && atom.provenance_verified === true && atom.applicability === 'applicable'
          && atom.result === 'observed' && timed(atom.observed_at))
          .map((atom:Value,index:number)=>({...atom,id:`child:${result.run_id}:${atom.id??index}`,predicate:source?'source-online':'target-online',cause_id:cause,child_run_id:result.run_id}))
        const discarded=childAtoms.length-atoms.length
        context.shared.diagnostic_loop.offline_reuse={...dependency,status:'completed',child_run_id:result.run_id,cause,mapped_atoms:atoms.length,discarded_atoms:discarded}
        return store(context,'fixed-availability',atoms.length?'observed':'unknown',{fixed_dependency:dependency,...asset,availability:{...childSummary,atoms:[]},atoms,gaps:[...(result.gaps??[]),...(atoms.length?[]:['子诊断未提供同目标、带来源与观测时间的SOC状态原子；其结论不作为父候选确认']),
          ...(discarded?[`${discarded}项子原子对象/谓词/来源不适用，未并入父候选`]:[])],
          message: atoms.length ? '已核对这台设备的在线记录。' : '已复核设备状态，未查到能确认这台设备当前是否在线的记录。'}, [], 'completed')
      },
      evidenceSummary: (input: Value) => evidenceSummary(input),
      controlledProposal(input: Value, config: Value, context: Context) {
        return controlledDiagnosticProposal(soc, readonlyMapping(context.shared.input, context.shared.assets.target?.assetId,
          context.shared.scope.time.initial_log_window), input, config, context)
      },
      async readonlyEvidence(input: Value, config: Value, context: Context) {
        // 固定 POST 只读步骤不进入受控提议的 GET 映射，参数只能由冻结范围生成。
        if (input.check === targetConnectionCheck) return observeTargetConnection(config, context)
        const receipts: Value[] = []
        const frozen = context.shared.input
        const initialWindow = context.shared.scope.time.initial_log_window
        const entry = readonlyMapping(frozen, context.shared.assets.target?.assetId, initialWindow)[input.check]
        if (!entry && input.check === 'pathEvidence') return store(context, input.check, 'not_checked', { message: '缺少明确历史查询窗，未读取路径流量。' })
        if (!entry) throw new Error('没有已核只读取证映射')
        try {
          const reply = await read(entry[0], entry[1], entry[2], config, context, receipts)
          const objectId = input.check === 'collectionCapability' ? `asset:${context.shared.assets.target.assetId}` : `pair:${frozen.source.ip}->${frozen.target.ip}`
          const atoms = normalizeDiagnosticAtoms(reply.data, { objectId, sourceId: config.connections[entry[0]], receiptId: receipts.at(-1)!.id, ...(input.check === 'portEvidence' ? { ip: frozen.target.ip, port: frozen.port, protocol: frozen.protocol } : {}) })
          const summary = evidenceSummary({ check: input.check, payload: reply.data })
          const endpoint = context.shared.assets.target ?? frozen.target
          const facts: Value = input.check === 'portEvidence' ? portFacts(reply.data,
            { ...frozen, from: frozen.from ?? initialWindow?.from, target: endpoint }, atoms, receipts.at(-1))
            : input.check === 'policyEvidence' ? flowFacts(reply.data, frozen, context.shared.scope.time.query_window ?? initialWindow)
              : input.check === 'pathEvidence' ? candidatePolicyFacts(reply.data, frozen)
                // 备选路由、采集能力只说明可能的关系或可读性，没有本次业务故障的判据。
                : { atoms: [], message: '仅保留现有 SOC 记录，不构成因果确认' }
          if (input.check === 'pathEvidence') {
             const { srcIp, dstIp, port, protocol, probeStartMs, probeEndMs } = entry[2]
             const traffic = projectPathTraffic(reply, { sourceIp: srcIp, targetIp: dstIp, port, protocol, windowStartMs: probeStartMs,
               translationAtoms: atoms.filter(atom => atom.predicate === 'nat-translation'),
               windowEndMs: probeEndMs, ...(frozen.sourcePort !== undefined ? { sourcePort: frozen.sourcePort } : {}) })
             // 原文回读、策略流和配置路径分别记账，不覆盖已取得的观察。
             const fact = store(context, input.check, traffic.flowSummary.exact || traffic.returnObservations.some(event => event.match === 'EXACT') ? 'observed' : 'unknown', { ...facts,
               path_traffic: traffic, status_detail: traffic.trafficStatus ?? traffic.status, source_query_window: summary.source_window,
               gaps: [...facts.gaps, ...traffic.gaps.map(gap => ({ check: input.check, ...gap }))] }, receipts)
             if (pathEventRead.phaseA && (frozen.includeEventDetail === true || initialWindow)
               && !context.shared.diagnostic_loop.denied_sources?.includes(config.connections?.[pathEventRead.alias])) {
               const selected = [...traffic.observations, ...traffic.returnObservations].filter(event => event.match === 'EXACT' && event.observerIp
                 && (frozen.includeEventDetail === true || event.action === 'DENY')).sort((a, b) =>
                 Number(b.action === 'DENY') - Number(a.action === 'DENY') || b.eventTimeMs - a.eventTimeMs).slice(0, pathEventRead.maxReads)
               for (const { index, id } of selected) {
                 const detailReceipts: Value[] = []
                 try {
                   const detail = await read(pathEventRead.alias, pathEventRead.operation, { index, id }, config, context, detailReceipts, receipts.length)
                   const merged = mergePathEventDetail(traffic, { index, id }, detail)
                   const observation = [...merged.observations, ...merged.returnObservations].find(event => event.index === index && event.id === id)
                   store(context, 'path-event-detail', observation?.detail ? 'observed' : 'unknown', { path_fact_id: fact.id,
                     event_ref: { index, id }, direction: observation?.direction ?? null, event_detail: observation?.detail ?? null, detail_reads: merged.detailReads,
                     gaps: merged.detailReads.flatMap(row => row.reason ? [{ status: row.status, reason: row.reason }] : []),
                     message: observation?.detail ? '已按索引和事件ID核对同一条原始日志，不新增流量计数或路径跳。' : '原始日志未通过同一事件核验。' }, detailReceipts)
                 } catch (error: any) {
                   if (error?.persistenceFailure) throw error
                   context.signal.throwIfAborted()
                   store(context, 'path-event-detail', detailReceipts.some(receipt => receipt.attempted) ? 'failed' : 'not_checked',
                     { path_fact_id: fact.id, event_ref: { index, id }, message: String(error.message), error: detailReceipts.at(-1)?.error }, detailReceipts)
                 }
               }
             }
             return fact
           }
           const evidence = input.check === 'portEvidence' ? { ...reply.data, status: facts.status_detail } : reply.data
          return store(context, input.check, summary.status === 'UNAVAILABLE' ? 'unavailable' : 'unknown', { evidence, status_detail: summary.status, source_query_window: summary.source_window,
            ...facts, gaps: [...(facts.gaps ?? []), ...summary.gaps.map((reason: string) => ({ check: input.check, status: 'unknown', reason }))] }, receipts)
        } catch (error: any) {
          if (error?.persistenceFailure) throw error
          context.signal.throwIfAborted()
          return store(context, input.check, 'failed', { message: String(error.message) }, receipts)
        }
      },
    },
  }
  Object.assign(workflow.components, evidenceLoop(workflow.components, policy, reassess))
  return workflow
}
