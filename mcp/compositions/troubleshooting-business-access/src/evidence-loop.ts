import { recordCheckFailure } from './check-failure.ts'
import { canonical } from '@harness-platform/security-operations/diagnostic-context.ts'
import { eligiblePathTraffic, pathTrafficRead, policyFlowRead, sourceTcpAction, targetConnectionRead, targetPortRead } from './tool-pool-v1.ts'
import { targetConnectionCheck, targetConnectionPlan } from './target-connection.ts'
type Value = Record<string, any>
export const loopConditions = Object.freeze({ sufficient: '证据充分→输出报告', rule: '规则有明确后继→校验并执行下一项', proposal: '无明确分支或存在冲突→受控提议并校验', stop: '无能力、无执行点或预算耗尽→明确停点' })

type Side = 'source' | 'target'
const sides: readonly Side[] = ['source', 'target']
const sideLabel = (side: Side) => side === 'source' ? '源端' : '目标端'
export const alertWindow = (time: Value) => time.query_window ?? time.initial_log_window
export function identityBlocker(identities?: Value) {
  const ambiguous = sides.filter(side => identities?.[side]?.status === 'ambiguous')
  if (ambiguous.length) return { kind: 'endpoint-identity-ambiguity', sides: ambiguous,
    reason: `${ambiguous.map(side => `${sideLabel(side)} ${identities?.[side]?.requested?.ip}`).join('、')} 命中多个独立端点；请先从候选清单提供对应 assetId。` }
}
export function endpointIdentities(facts: Value[]) {
  return facts.findLast(fact => fact.check === 'unique-endpoints')?.endpoint_identities
}

// IP 型只读入口可使用冻结地址；资产型入口仍须使用已核对的资产身份。
export function addressOnlyEvidence(identity: Value | undefined, requested: Value | undefined) {
  return ['not_found', 'failed'].includes(identity?.status) && !!requested?.ip
    && requested.assetId === undefined && identity?.requested?.ip === requested.ip
    && !identity.secondary_address_conflicts?.length
}

export function endpointVerificationNeeded(shared: Value) {
  const request = shared.scope.requested
  const facts = Object.values<Value>(shared.facts)
  const identities = endpointIdentities(facts)
  const port = facts.findLast(item => item.check === 'portEvidence')
  const addressOnly = addressOnlyEvidence(identities?.target, request.target)
  const source = !!shared.assets.source || addressOnlyEvidence(identities?.source, request.source)
  const currentPortCheck = port && ['completed', 'failed'].includes(port.execution_status)
  const conflicts = shared.causes.some((cause: Value) => ['policy-block', 'service-not-listening'].includes(cause.id) && cause.status === 'conflict')
  return request.protocol === 'tcp' && !shared.scope.time?.query_window
    && (addressOnly || currentPortCheck || conflicts || source && !!shared.assets.target
      || port && shared.causes.some((cause: Value) => cause.id === 'policy-block' && cause.status === 'supported'))
}

const endpointVerificationAvailable = (shared: Value, config: Value) =>
  config.connections?.response === sourceTcpAction.serverId && endpointVerificationNeeded(shared)

// 逐个已核端点复用子诊断。已经失败的一端也记作尝试，另一端不受影响。
export function availabilitySide(shared: Value, explicit = false) {
  const done = new Set(Object.values<Value>(shared.facts).filter(fact => fact.check === 'fixed-availability').map(fact => fact.assetId))
  return sides.find(side => Number.isSafeInteger(shared.assets[side]?.assetId) && (explicit || !done.has(shared.assets[side].assetId))
    && shared.causes.some((cause: Value) => cause.id === (side === 'source' ? 'source-abnormal' : 'target-offline')
      && ['supported','conflict'].includes(cause.status)))
}

/** 仅投影身份挡住的主诊断检查，不构造为已执行事实或伪造节点/回执。 */
export function identityBlockedChecks(blocker: NonNullable<ReturnType<typeof identityBlocker>>, facts: Value[]) {
  const configured = [
    { check: 'source-soc-state', title: '源端状态', requires: ['source'], observations: ['source-soc-state'] },
    { check: 'target-soc-state', title: '目标状态', requires: ['target'], observations: ['target-soc-state'] },
    { check: 'pathEvidence', title: '链路与路由', requires: sides, observations: ['configuration-path', 'pathEvidence', 'routeEvidence'] },
    { check: 'policyEvidence', title: '策略放行或阻断', requires: sides, observations: ['policyEvidence'] },
    { check: 'portEvidence', title: '目标监听与服务', requires: sides, observations: ['portEvidence'] },
    { check: 'authentication', title: '业务应用认证', requires: sides, observations: ['application-authentication', 'authentication'] },
  ]
  return configured.flatMap(({ check, title, requires, observations }) => {
    const blocking_sides = blocker.sides.filter(side => requires.includes(side))
    if (!blocking_sides.length || facts.some(fact => observations.includes(fact.check) && fact.execution_status !== 'not_executed')) return []
    const reason = `${blocking_sides.map(sideLabel).join('、')}有多个候选，未冻结对应端点；本轮未执行${title}检查。${check === 'authentication' ? '确认端点后仍需核对业务应用认证证据来源。' : ''}`
    return [{ check, title, reason, blocking_sides, status: 'not_checked', execution_status: 'not_executed', executed: false }]
  })
}

// 每个方法只完成画布对应的一步；没有隐藏调度循环或跨Run存储。
export function evidenceLoop(components: Value, policy: Value, reassess: (context: any, fact: Value) => void, store: Function) {
  const state = (context: Value) => context.shared.diagnostic_loop
  const publishStage = (context: Value, stage: 'checking' | 'evaluating' | 'summarizing', check?: string) => {
    if (!['root/execute', 'root/candidates', 'root/report', 'root/stop'].includes(context.nodeId)) return
    context.progress.call({ ...context, nodeId: 'root/status' }, {
      status: stage === 'summarizing' ? 'completed' : 'running',
      result: { items: [{ schema: 'secops-fault-progress/v1', run_id: context.runId, stage, ...(check && { check }),
        ...(Object.keys(context.shared.facts).length > 0 && { evidence_node: 'root/candidates' }) }] },
    })
  }
  const snapshot = (context: Value, extra: Value = {}) => ({ diagnostic_id: context.shared.diagnostic_id ?? context.runId, round: state(context).round, ...extra })
  const stop = (context: Value, reason: string) => { state(context).stop_reason = reason; return snapshot(context, { route: 'stop', reason }) }
  const report = (config: Value, context: Value) => {
    publishStage(context, 'summarizing')
    const loop = state(context)
    const result = components.loopFinalReport({ terminal: loop.stop_reason ? 'evidence-loop-stopped' : 'evidence-loop-report' }, config, context)
    return { ...result, diagnostic_loop: structuredClone(loop) }
  }
  const checks: Value = {
    availability: { component: 'availability', purpose: '固定版本设备可用性复用' },
    identity: { component: 'resolve', purpose: '唯一核对冻结对象' },
    sourceState: { component: 'sourceState', purpose: '区分源SOC状态证据' },
    targetState: { component: 'targetState', purpose: '区分目标SOC状态证据' },
    path: { component: 'path', purpose: '核对原连接配置路径模型' },
    sourceAlerts: { component: 'sourceAlerts', purpose: '读取源历史窗相关告警' },
    targetAlerts: { component: 'targetAlerts', purpose: '读取目标历史窗相关告警' },
    portEvidence: { component: 'readonlyEvidence', purpose: '核对目标原端口的已有监听证据' },
    [targetConnectionCheck]: { component: 'readonlyEvidence', purpose: '读取原故障窗内目标本机的入站 TCP 事件' },
    routeEvidence: { component: 'readonlyEvidence', purpose: '区分原链路路由候选' },
    policyEvidence: { component: 'readonlyEvidence', purpose: '区分原五元组策略证据' },
    pathEvidence: { component: 'readonlyEvidence', purpose: '读取原链路已有路径证据，不发探测' },
    collectionCapability: { component: 'readonlyEvidence', purpose: '疑似离线目标的采集适用性' },
    endpointVerification: { component: 'endpointVerification', purpose: '为原客户端建连和目标端口监听核对当前能力' },
  }
  const connectionAliases: Record<string, string[]> = {
    identity: ['master'], sourceState: ['master'], targetState: ['master'], portEvidence: ['master'],
    path: ['graph'], pathEvidence: ['graph'], policyEvidence: ['graph'], routeEvidence: ['graph'],
    [targetConnectionCheck]: ['master', 'event'], collectionCapability: ['master'],
    sourceAlerts: ['detect'], targetAlerts: ['detect'], endpointVerification: ['response'],
  }
  const sourceAllowed = (check: string, context: Value, config: Value) => !(connectionAliases[check] ?? [])
    .some(alias => state(context).denied_sources?.includes(config.connections?.[alias]))
  const fingerprint = (name: string, context: Value) => canonical([name, context.shared.scope.requested, checks[name].purpose,
    ...(name === 'availability' ? [availabilitySide(context.shared) ?? null] : [])])
  const blockerOf = (context: Value) => identityBlocker(endpointIdentities(Object.values<Value>(context.shared.facts)))
  const independentStatus = (check: string, context: Value) =>
    (check === 'sourceState' && Boolean(context.shared.assets.source)) || (check === 'targetState' && Boolean(context.shared.assets.target))
  const addressReady = (side: Side, context: Value) => {
    if (context.shared.assets[side]) return true
    const requested = context.shared.scope.requested[side]
    const identity = endpointIdentities(Object.values<Value>(context.shared.facts))?.[side]
    return addressOnlyEvidence(identity, requested)
  }
  const addressPairReady = (context: Value) => sides.every(side => addressReady(side, context))
  const historicalTrafficReady = (context: Value) => {
    const { requested, time } = context.shared.scope
    return eligiblePathTraffic({ ...requested, ...time.initial_log_window }) && addressPairReady(context)
  }
  // 每轮重算可用规则和区分价值；不是必执行清单，不等待所有分支汇总。
  function nextRule(context: Value, config: Value) {
    const loop = state(context), assets = context.shared.assets, causes = context.shared.causes
    const unresolved = (ids: string[]) => !causes.length || causes.some((cause: Value) => ids.includes(cause.id) && ['unknown', 'supported', 'insufficient_capability', 'conflict'].includes(cause.status))
    const verification = Object.values<Value>(context.shared.facts).findLast(fact => fact.check === 'endpointVerification')?.endpoint_verification
    const withoutSourceProbe = ['NO_REGISTERED_PROVIDER', 'NO_ELIGIBLE_DEVICE', 'DISCOVERY_FAILED'].includes(verification?.source?.status)
    const rules = [
      { check: 'sourceState', ready: !!assets.source, value: 80, ids: ['source-abnormal'], reason: '源身份已唯一，当前状态可区分源端候选' },
      { check: 'targetState', ready: !!assets.target, value: 80, ids: ['target-offline'], reason: '目标身份已唯一，状态检查不依赖源状态结论或时间原子' },
      { check: 'portEvidence', ready: targetPortRead.phaseA && addressReady('target', context) && !!context.shared.scope.requested.port, value: targetPortRead.priority, ids: ['service-not-listening'], reason: '按冻结的目标 IP、协议和端口读取既有证据；台账无匹配时仍可查询' },
      { check: targetConnectionCheck, ready: config.connections?.event === targetConnectionRead.serverId && targetConnectionPlan(context.shared).ready,
        value: targetConnectionRead.priority, ids: [], reason: '已有路径或端口证据不能判明目标接收；在原窗口复核目标本机入站 TCP 观察' },
      { check: 'policyEvidence', ready: policyFlowRead.phaseA && addressPairReady(context), value: policyFlowRead.priority, ids: ['policy-block'], reason: '按冻结的源、目标、协议和端口读取独立策略流记录；其查询窗不替代历史窗' },
      { check: 'pathEvidence', ready: historicalTrafficReady(context), value: pathTrafficRead.priority, ids: ['link-abnormal', 'policy-block'], reason: '以原连接和明确历史窗读取已有网络设备观察，不依赖客户端动作资格，也不发探测' },
      { check: 'path', ready: addressPairReady(context), value: 85, ids: ['link-abnormal', 'policy-block'], reason: '核对原连接的有序路径和相邻接口，或取得候选接入分段' },
      { check: 'routeEvidence', ready: addressPairReady(context), value: 50, ids: ['link-abnormal'], reason: '按已核对的源、目的 IP 查询候选路由，补充链路证据' },
      { check: 'sourceAlerts', ready: !!assets.source && !!alertWindow(context.shared.scope.time), value: 40, ids: ['source-abnormal'], reason: '在排查时段读取源设备告警' },
      { check: 'targetAlerts', ready: !!assets.target && !!alertWindow(context.shared.scope.time), value: 40, ids: ['target-offline', 'service-not-listening'], reason: '在排查时段读取目标设备告警' },
      { check: 'availability', ready: typeof components.availability === 'function' && !!availabilitySide(context.shared), value:95, ids:['source-abnormal','target-offline'], reason:'疑似离线按需复用固定版本设备可用性，保留同诊断来源' },
      { check: 'collectionCapability', ready: !!assets.target && (withoutSourceProbe || causes.some((cause: Value) => cause.id === 'target-offline' && cause.status === 'supported')),
        value: 90, ids: withoutSourceProbe ? [] : ['target-offline'], reason: '按已核对目标查询采集能力与观测缺口' },
      { check: 'endpointVerification', ready: endpointVerificationAvailable(context.shared, config),
        value: 37, ids: [], reason: '已有记录不足或冲突，核对同一源和目标的现场取证能力' },
    ]
    const blocker = blockerOf(context)
    return rules.filter(rule => rule.ready && sourceAllowed(rule.check, context, config)
      && (!blocker || independentStatus(rule.check, context)) && (!rule.ids.length || unresolved(rule.ids))
      && typeof components[checks[rule.check].component] === 'function' && !loop.attempts[fingerprint(rule.check, context)]).sort((a, b) => b.value - a.value)[0]
  }
  function validate(value: Value, context: Value, config: Value) {
    const check = checks[value.check], loop = state(context)
    if (!check) return stop(context, '未核能力或无明确执行点；不虚构动作')
    if (!sourceAllowed(value.check, context, config)) return stop(context, '该检查依赖已拒绝访问的 SOC 来源，保留原拒绝记录。')
    if (context.shared.request_count >= policy.request_limit || loop.round >= loop.round_limit) return stop(context, '预算耗尽')
    // 真实多候选先由用户选定端点；只允许唯一对侧的独立 SOC 状态快照。
    const blocker = blockerOf(context)
    if (blocker && !independentStatus(value.check, context)) return stop(context, blocker.reason)
    // 非歧义的缺口不阻断仅依赖已核对象的独立检查。
    if (value.check === 'pathEvidence' && !historicalTrafficReady(context)) return stop(context, '历史窗或原连接身份未核对，未读取路径流量')
    if (value.check === targetConnectionCheck) {
      const plan = targetConnectionPlan(context.shared)
      if (!plan.ready) return stop(context, plan.reason)
      if (config.connections?.event !== targetConnectionRead.serverId) return stop(context, '当前版本未绑定已核事件读取连接；未查目标 TCP 记录。')
    }
    if (value.check === 'endpointVerification' && !endpointVerificationAvailable(context.shared, config)) {
      return stop(context, '当前没有适用的端点补证检查或未绑定动作目录')
    }
    if (value.check !== 'identity') {
      if (value.check === 'path' && !addressPairReady(context)) return stop(context, '原连接端点有冲突或解析失败，无法读取业务路径')
      if (value.check === 'availability' && !availabilitySide(context.shared)) return stop(context, '没有尚未核查、身份唯一且状态异常的设备')
      if (/^target/.test(value.check) && !context.shared.assets.target) return stop(context, '目标身份未唯一解析，无法执行目标侧检查')
      if (/^source/.test(value.check) && !context.shared.assets.source) return stop(context, '源身份未唯一解析，无法执行源侧检查')
      if (value.check === 'portEvidence' && !addressReady('target', context)) return stop(context, '目标地址有冲突或解析失败，无法读取端口证据')
      if (value.check === 'policyEvidence' && !addressPairReady(context)) return stop(context, '原连接端点有冲突或解析失败，无法读取策略流记录')
      if (value.check === 'routeEvidence' && !addressPairReady(context)) return stop(context, '原连接端点有冲突或解析失败，无法读取候选路由')
      if (value.check === 'collectionCapability' && !context.shared.assets.target) return stop(context, '目标身份未唯一解析，无法核对采集能力')
    }
    if (/Alerts$/.test(value.check) && !alertWindow(context.shared.scope.time)) return stop(context, '缺少告警查询时段')
    const key = fingerprint(value.check, context)
    if (loop.attempts[key]) return stop(context, '重复检查已抑制；执行未知须先核原请求，不自动重发')
    loop.pending = { check: value.check, purpose: check.purpose, key }
    return snapshot(context, { validated: true, check: value.check })
  }
  return {
    loopAccept: (_value: Value, _config: Value, context: Value) => snapshot(context, { scope: context.shared.scope, fault_started_at: context.shared.scope.time.fault_started_at }),
    loopContext: (_value: Value, _config: Value, context: Value) => snapshot(context, { request_limit: policy.request_limit, round_limit: state(context).round_limit, continuation: 'resume_run_id: same version/scope/session authorization; unknown attempts never replay' }),
    loopFirst: (_value: Value, config: Value, context: Value) => {
      if (state(context).stop_reason) return stop(context, state(context).stop_reason)
      // 已由本次resolve唯一核对的对象可选独立检查；用户声明的ID本身不跳过核验。
      const resolved = Object.values<Value>(context.shared.facts).some(fact => fact.check === 'unique-endpoints' && (fact.status === 'observed' || fact.status === 'partial') && fact.result !== false)
      const rule = resolved && nextRule(context, config)
      const blocker = blockerOf(context)
      return blocker && !rule ? stop(context, blocker.reason) : validate({ check: rule ? rule.check : 'identity' }, context, config)
    },
    async loopExecute(_value: Value, config: Value, context: Value) {
      const loop = state(context), pending = loop.pending
      if (!pending || loop.stop_reason) { loop.staged = []; return stop(context, loop.stop_reason ?? '无经校验的下一检查') }
      loop.attempts[pending.key] = { status: 'unknown', node_id: context.nodeId, round: ++loop.round }
      context.progress({status:'completed',result:{kind:'diagnostic-attempt',diagnostic_loop:structuredClone(loop)}})
      // 事实先暂存，后续append/candidates节点分别提交和评估。
      // 原子组件保留其请求/响应/解析错误；本节点不自动重试。
      loop.staged = []; loop.defer_append = true
      let result
      publishStage(context, 'checking', pending.check)
      try { result = await components[checks[pending.check].component]({ check: pending.check }, config, context) }
      catch (error) {
        result = recordCheckFailure(context, pending.check, error, store)
        loop.attempts[pending.key].status = 'failed'
      } finally { loop.defer_append = false }
      loop.last = { check: pending.check, result, fact_ids: loop.staged.map((entry: Value) => entry.fact.id) }
      if (loop.attempts[pending.key].status === 'unknown') loop.attempts[pending.key].status = 'returned'
      loop.pending = null
      return snapshot(context, loop.last)
    },
    loopAppend: (_value: Value, _config: Value, context: Value) => {
      for (const { fact, receipts } of state(context).staged ?? []) {
        context.shared.facts[fact.id] = fact
        for (const receipt of receipts) context.shared.receipts[receipt.id] = receipt
      }
      return snapshot(context, { appended_fact_ids: state(context).last?.fact_ids ?? [], facts: Object.values(context.shared.facts), gaps: Object.values<Value>(context.shared.facts).flatMap(fact => fact.gaps ?? []) })
    },
    loopCandidates: (_value: Value, _config: Value, context: Value) => {
      for (const { fact } of state(context).staged ?? []) reassess(context, fact)
      state(context).staged = []
      // 平台按nodeId替换result；循环节点每次提交累计快照，不能只提交本轮。
      context.progress({ status: 'completed', result: { kind: 'fault-check', items: Object.values(context.shared.facts), causes: context.shared.causes, rounds: context.shared.rounds, diagnostic_loop: structuredClone(state(context)) } })
      publishStage(context, 'evaluating')
      return snapshot(context, { candidates: context.shared.causes, rounds: context.shared.rounds })
    },
    loopDecision(_value: Value, config: Value, context: Value) {
      const loop = state(context), causes = context.shared.causes
      if (loop.stop_reason) return stop(context, loop.stop_reason)
      const authPattern = /(?:\b401\b|\b403\b|API Key 无效|权限拒绝)/i
      const deniedSources = new Set<string>()
      const scopedSources = ['graph', 'event', 'detect', 'response'].map(alias => config.connections?.[alias]).filter(Boolean)
      const authProblem = Object.values<Value>(context.shared.facts).filter(fact => fact.check !== 'path-event-detail').flatMap(fact => {
        const endpointFailures = Object.values<Value>(fact.endpoint_identities ?? {}).filter(identity => identity.status === 'failed').map(identity => identity.reason)
        const targetDenied = fact.check === targetConnectionCheck && Array.isArray(fact.request_attempts) && fact.request_attempts.some((attempt: Value) => attempt.status === 'failed'
          && ([401, 403].includes(attempt.http_status) || /^(?:401|403|FORBIDDEN|UNAUTHORIZED)$/i.test(String(attempt.error_code))))
        const message = targetDenied ? fact.message : [fact.message, fact.error, ...endpointFailures].find(reason => typeof reason === 'string' && authPattern.test(reason))
        const references = Array.isArray(fact.raw_receipt_refs) ? fact.raw_receipt_refs : []
        const denied = references.filter(ref => ref?.run_id === context.runId)
          .map(ref => context.shared.receipts?.[ref.receipt_id])
          .filter(receipt => receipt?.attempted === true && receipt.error && [receipt.http_status, receipt.mcp_status, receipt.error_code]
            .some(status => /^(?:401|403|FORBIDDEN|UNAUTHORIZED)$/iu.test(String(status))))
        if (!message && !denied.length) return []
        if (fact.check !== 'unique-endpoints' && addressPairReady(context) && denied.length
          && denied.every(receipt => scopedSources.includes(receipt.serverId) && receipt.serverId !== config.connections?.master)) {
          denied.forEach(receipt => deniedSources.add(receipt.serverId))
          return []
        }
        return [{ fact, message: message ?? denied[0]?.error }]
      })[0]
      if (authProblem) {
        loop.blocker = { kind: 'soc-authentication', evidence_id: authProblem.fact.id, retryable: false, message: authProblem.message }
        return stop(context, 'SOC认证/授权401或403：停止本次取证；不自动重试、不沿用旧资产ID，需有效服务凭据或权限变更后复验')
      }
      if (deniedSources.size) loop.denied_sources = [...deniedSources]
      const blocker = blockerOf(context)
      if (blocker) {
        // 不让两端相关证据或模型提议越过待确认身份；对侧状态已有保留即可停。
        const rule = nextRule(context, config)
        return rule ? snapshot(context, { route: 'rule', check: rule.check, reason: rule.reason }) : stop(context, blocker.reason)
      }
      if (context.shared.request_count >= policy.request_limit || loop.round >= loop.round_limit) return stop(context, '预算耗尽')
      if (loop.last?.check === 'identity' && loop.last.result.ready !== true && !addressReady('target', context)
        && !endpointVerificationAvailable(context.shared, config)) return stop(context, '对象身份缺口或读取错误')
      const offline = causes.find((cause: Value) => ['source-abnormal', 'target-offline'].includes(cause.id) && cause.status === 'supported')
      if (offline && !loop.offline_reuse) loop.offline_reuse = {candidate_id:offline.id,status:'requested',evidence_ids:offline.support?.evidence_ids??[]}
      if (causes.some((cause: Value) => cause.status === 'conflict')) {
        const endpointRule = typeof components.endpointVerification === 'function'
          && endpointVerificationAvailable(context.shared, config) && sourceAllowed('endpointVerification', context, config)
          && !loop.attempts[fingerprint('endpointVerification', context)]
        if (endpointRule) return snapshot(context, { route: 'rule', check: 'endpointVerification', reason: '端点或策略证据冲突，核对独立验证能力' })
      }
      const rule = nextRule(context, config)
      if (rule) return snapshot(context, { route: 'rule', check: rule.check, reason: rule.reason })
      if (causes.some((cause: Value) => cause.status === 'confirmed') && !causes.some((cause: Value) => cause.status === 'conflict')) return snapshot(context, { route: 'sufficient' })
      if (deniedSources.size) return stop(context, '已完成可独立执行的检查。其余检查受 SOC 来源权限限制，原错误已保留。')
      const targetRead = Object.values<Value>(context.shared.facts).findLast(fact => fact.check === targetConnectionCheck)
      if (targetRead?.target_connection?.observations.length) {
        return stop(context, '目标入站 TCP 观察已保存；该连接没有已核的同请求应用日志读取入口或原客户端失败回执。')
      }
      return snapshot(context, { route: 'proposal', reason: '无尚未尝试且前置满足、有区分价值的明确规则；保留逐项证据缺口' })
    },
    loopRule: (value: Value, config: Value, context: Value) => {
      const selected = validate(value, context, config)
      if (selected.validated) {
        state(context).pending.reason = value.reason ?? checks[value.check].purpose
        state(context).pending.selection = 'rule'
        if(context.shared.rounds.at(-1)) Object.assign(context.shared.rounds.at(-1),{next_check:value.check,reason:state(context).pending.reason})
        context.progress({ status: 'completed', result: { kind: 'diagnostic-selection', round: state(context).round + 1, pending: state(context).pending } })
      }
      return selected
    },
    async loopProposal(_value: Value, config: Value, context: Value) {
      if (typeof components.controlledProposal !== 'function') return stop(context, '无公开受控提议执行合同及实时能力Schema校验器；未调用LLM、未执行未核动作')
      if (!context.shared.assets.source || !context.shared.assets.target) return stop(context, '对象尚未唯一核验，拒绝提议')
      if (context.shared.request_count >= policy.request_limit || state(context).round >= state(context).round_limit) return stop(context, '预算耗尽')
      const available_checks = Object.keys(checks).filter(name => name !== 'identity' && name !== targetConnectionCheck && name !== 'endpointVerification' && !state(context).attempts[fingerprint(name, context)]
        && (name !== 'pathEvidence' || historicalTrafficReady(context)) && (!/Alerts$/.test(name) || alertWindow(context.shared.scope.time)))
      try {
        const proposal = await components.controlledProposal({ available_checks }, config, context)
        if (!proposal?.check) return stop(context, proposal?.reason ?? '无合规的下一检查')
        const validated = validate(proposal, context, config)
        if (validated.validated) {
          state(context).pending.reason = proposal.reason
          state(context).pending.selection = 'controlled-proposal'
          if(context.shared.rounds.at(-1)) Object.assign(context.shared.rounds.at(-1),{next_check:proposal.check,reason:proposal.reason})
          context.progress({ status: 'completed', result: { kind: 'diagnostic-selection', round: state(context).round + 1, pending: state(context).pending, proposals: state(context).proposals } })
        }
        return validated
      } catch (error: any) {
        // 外部中止（实例重载/请求取消）与提议失败都不丢弃已保存证据：收口为 unknown 报告，由新运行复验。
        const aborted = Boolean(context.signal?.aborted)
        state(context).proposal_error = { message: String(error?.message ?? error), aborted, at: new Date().toISOString() }
        return stop(context, aborted
          ? '本轮在受控提议阶段被外部中止（实例重载或请求取消）；已保存事实保留，停止并输出 unknown 报告；同范围新运行可收口'
          : `受控提议未通过：${error?.message ?? error}；未执行、不自动重试`)
      }
    },
    loopReport: (_value: Value, config: Value, context: Value) => report(config, context),
    loopStop: (_value: Value, config: Value, context: Value) => ({ ...report(config, context), stop_reason: state(context).stop_reason ?? '执行点或能力缺口' }),
  }
}
