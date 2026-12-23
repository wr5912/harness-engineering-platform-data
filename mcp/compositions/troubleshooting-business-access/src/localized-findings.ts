// 只提取可单独核查的事实，不能将途经设备的拒绝和目标侧另一个问题拼成同一请求。
type Value = Record<string, any>
const bounded = (value: unknown) => typeof value === 'string' && /^[\w.:/-]{1,128}$/u.test(value)
export function inFaultWindow(value: unknown, input: Value, receivedAt?: string) {
  if (typeof value !== 'string' || !/T.*(?:Z|[+-]\d{2}:\d{2})$/iu.test(value)) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && (!input.from || time >= Date.parse(input.from))
    && (!receivedAt || time <= Date.parse(receivedAt))
    && (!input.faultStartedAt || time >= Date.parse(input.faultStartedAt)) && (!input.to || time < Date.parse(input.to))
}

export function serviceObservation(input: Value, atoms: readonly Value[], raw: unknown) {
  const current = atoms.filter(atom => bounded(atom.source_id) && bounded(atom.receipt_id) && inFaultWindow(atom.observed_at, input))
  const unique = (predicate: string) => new Set(current.filter(atom => atom.predicate === predicate).map(atom => atom.value))
  if (unique('listener-state').size !== 1 || unique('service-state').size !== 1) return
  const state = current.find(atom => atom.predicate === 'service-state' && ['stopped','running'].includes(atom.value))
  if (!state) return
  const same = (atom: Value) => atom.source_id === state.source_id && atom.receipt_id === state.receipt_id
    && atom.observed_at === state.observed_at
  const listener = current.find(atom => same(atom) && atom.predicate === 'listener-state'
    && atom.value === (state.value === 'stopped' ? 'not-listening' : 'listening'))
  if (!listener) return
  const exit = state.value === 'stopped' && unique('service-exit-reason').size === 1
    ? current.find(atom => same(atom) && atom.predicate === 'service-exit-reason' && bounded(atom.value)) : null
  const row = exit && Array.isArray(raw) ? raw[Number(exit.id.split(':').at(-1))] : null
  const hasExit = exit && bounded(row?.eventId) && row.predicate === exit.predicate && row.value === exit.value
  return { state: state.value, listener: listener.value, observed_at: state.observed_at,
    source_id: state.source_id, evidence_ids: [state.id, listener.id, ...(hasExit ? [exit.id] : [])],
    ...(hasExit && { exit_reason: exit.value, exit_event_id: row.eventId }) }
}

function verifiedDecision(input: Value, items: Value[]) {
  // 未冻结源端口、只有探测时间窗或 SOC 仅报告配置匹配时，不认领原请求。
  if (!Number.isSafeInteger(input.sourcePort) || !input.from || !input.to || !input.faultStartedAt) return
  if (items.some(item => item.translation_unresolved)) return
  const detail = items.find(item => item.check === 'path-event-detail' && item.status === 'observed' && item.event_detail?.ruleId)
  if (!detail || !detail.event_ref?.id || !detail.event_ref.index) return
  const parent = items.find(item => item.id === detail.path_fact_id && item.check === 'pathEvidence' && item.status === 'observed')
  const traffic = parent?.path_traffic
  if (!parent || !traffic?.connectionMatches || !traffic.windowMatches || traffic.sameSessionConfirmed !== true
    || traffic.requestedWindow?.startMs !== Date.parse(input.from) || traffic.requestedWindow?.endMs !== Date.parse(input.to)
    || traffic.failures?.length || traffic.flowSummary?.excluded || traffic.flowSummary?.partial
    || traffic.pagination?.status !== 'COMPLETE') return
  const sameRef = (row: Value) => row.index === detail.event_ref.index && row.id === detail.event_ref.id
  if (!detail.detail_reads?.some((row: Value) => sameRef(row) && row.status === 'VERIFIED')) return
  const forward: Value[] = traffic.observations ?? [], returns: Value[] = traffic.returnObservations ?? []
  const event = [...forward, ...returns].find(sameRef), raw = detail.event_detail
  if (!event || !['ALLOW','DENY'].includes(event.action) || event.match !== 'EXACT'
    || !event.observerIp || event.observerIp !== raw.observerIp || event.eventTimeMs !== raw.eventTimeMs
    || !Number.isFinite(event.eventTimeMs) || !inFaultWindow(new Date(event.eventTimeMs).toISOString(), input)
    || event.protocol !== input.protocol.toUpperCase()) return
  const reversed = ['REVERSE', 'RETURN'].includes(event.direction)
  const translated = traffic.translationReported || items.some(item => item.translated)
  if (translated && !event.translation) return
  if (reversed) {
    if (event.translation) {
      // 原始会话已在流量层按唯一转换记录校验。后到的配置路径如果给出相反的映射，不能认领该事件。
      if (items.some(item => item.translation_hint?.source && item.translation_hint.source !== event.dstIp
        || item.translation_hint?.target && item.translation_hint.target !== event.srcIp)) return
    } else if (event.srcIp !== input.target.ip || event.dstIp !== input.source.ip
      || event.srcPort !== input.port || event.dstPort !== input.sourcePort) return
    if (forward.some(row => row.action === 'DENY' || row.eventTimeMs > event.eventTimeMs)
      || returns.some(row => !sameRef(row) && (row.observerIp === event.observerIp || row.action === 'DENY'))) return
  } else if (event.direction !== 'FORWARD' || event.srcIp !== input.source.ip || event.dstIp !== input.target.ip
    || event.dstPort !== input.port || event.srcPort !== input.sourcePort
    || forward.some(row => !sameRef(row) && (row.observerIp === event.observerIp
      || event.action === 'DENY' && (row.action === 'DENY' || row.eventTimeMs > event.eventTimeMs)))
    || event.action === 'DENY' && returns.some(row => row.match === 'EXACT')) return
  const direction = ['in','inbound'].includes(raw.interfaceDirection) ? 'in'
    : ['out','outbound'].includes(raw.interfaceDirection) ? 'out' : null
  return { raw, event, direction, parent, detail, reversed, forward }
}

function sameEnforcementPoint(rule: Value, raw: Value, direction: string | null) {
  return rule.applicability === 'matched' && rule.status === 'abnormal' && rule.scope === 'ordered'
    && raw.observerIp === rule.ip && raw.sourceAssetId && String(raw.sourceAssetId) === rule.deviceId
    && raw.interfaceName && rule.interface === raw.interfaceName && direction && rule.direction === direction
}

const sameRequest = (item: Value, runId: string, input: Value) => item.run_id === runId
  && item.protocol === input.protocol && item.port === input.port
const inRun = (item: Value, runId: string, input: Value) => item.execution_status === 'completed' && sameRequest(item, runId, input)

/** 保留原回执和当时配置。只改同次请求在同一设备、接口及方向上的判定，不作全路径放行结论。 */
export function reconcilePolicyChecks(items: Value[], runId: string, input: Value) {
  const completed = items.filter(item => inRun(item, runId, input))
  const decision = verifiedDecision(input, completed)
  if (!decision || decision.reversed || decision.event.action !== 'ALLOW') return items
  const { raw, direction, parent, detail } = decision
  return items.map(item => {
    if (!completed.includes(item) || item.check !== 'configuration-path' || !item.business_path?.complete
      || !item.policy_checks?.some((rule: Value) => sameEnforcementPoint(rule, raw, direction))) return item
    const policy_checks = item.policy_checks.map((rule: Value) => !sameEnforcementPoint(rule, raw, direction) ? rule : {
      ...rule, configured_verdict: rule.verdict, verdict: 'ALLOW_OBSERVED', applicability: 'superseded', status: 'normal',
      observed_rule_id: raw.ruleId, evidence_ids: [parent.id, detail.id], observed_at: new Date(raw.eventTimeMs).toISOString(),
      message: '同一请求在这个接口被规则 ' + raw.ruleId + ' 放行。配置中的拒绝规则没有拦住这次请求。',
    })
    return { ...item, policy_checks }
  })
}

function policyDenial(input: Value, items: Value[]) {
  const decision = verifiedDecision(input, items)
  if (!decision || decision.event.action !== 'DENY') return
  const { event, raw, direction, parent, detail, reversed, forward } = decision
  const position = [raw.interfaceName, direction === 'in' ? '入方向' : direction === 'out' ? '出方向' : ''].filter(Boolean).join(' ')
  const origin = [raw.observerIp, position].filter(Boolean).join(' ')
  if (reversed) {
    const observers = forward.map(row => row.observerIp).filter(Boolean)
    return { kind: 'policy-deny', scope: 'return', ip: raw.observerIp, ruleId: raw.ruleId,
      path_relation: !observers.length ? 'unknown' : observers.includes(raw.observerIp) ? 'same-observer' : 'different-observer',
      ...(raw.interfaceName && { interface: raw.interfaceName }), ...(direction && { direction }),
      ...(event.translation && { mapping_id: event.translation.mappingId, mapping_evidence_id: event.translation.evidenceId }),
      observed_at: new Date(event.eventTimeMs).toISOString(), evidence_ids: [parent.id, detail.id],
      message: '回程经过 ' + origin + ' 时，规则 ' + raw.ruleId + ' 拒绝了返回流量。' }
  }
  const candidates = items.filter(item => item.check === 'configuration-path' && item.business_path?.complete
    && !item.translated && !item.translation_unresolved)
    .flatMap(item => (item.policy_checks ?? []).filter((rule: Value) => sameEnforcementPoint(rule, raw, direction)
      && String(rule.ruleId) === raw.ruleId && rule.acl != null).map((rule: Value) => ({ item, rule })))
  const associated = candidates.length === 1 ? candidates[0] : null
  const label = associated ? 'ACL ' + associated.rule.acl + ' 的规则 ' : '规则 '
  return { kind: 'policy-deny', scope: 'original', ip: raw.observerIp, ruleId: raw.ruleId,
    ...(raw.interfaceName && { interface: raw.interfaceName }), ...(direction && { direction }),
    ...(associated && { acl: associated.rule.acl }), observed_at: new Date(event.eventTimeMs).toISOString(),
    evidence_ids: [parent.id, detail.id, ...(associated ? [associated.item.id] : [])],
    message: origin + ' 的' + label + raw.ruleId + ' 拒绝了这次请求。' }
}

function interfaceFindings(items: Value[]) {
  const findings: Value[] = []
  for (const item of items) {
    if (item.check !== 'configuration-path' || !item.business_path?.complete || item.translated || item.translation_unresolved) continue
    // 后继策略读取可以独立失败。保留已核实的路径回执，不允许引用失败或未登记的读取。
    const successful = item.request_attempts?.filter((attempt: Value) => attempt.status === 'completed' && attempt.response_received === true
      && ['get_reachability_path_by_ip', 'get_graph_path_query'].includes(attempt.name) && item.path_scope?.receipt_ids?.includes(attempt.id)
      && item.raw_receipt_refs?.some((ref: Value) => ref.run_id === item.run_id && ref.receipt_id === attempt.id)) ?? []
    for (const link of item.link_checks ?? []) {
      if (link.observation_conflict || link.binding_conflict || link.non_forwarding) continue
      for (const side of ['from', 'to']) {
        const node = link[side], rows: Value[] = node?.observations ?? []
        if (!rows.length || rows.some(row => row.value === 'standby' || row.value === 'blocking')) continue
        const first = rows[0]
        if (!successful.some((attempt: Value) => rows.every(row => row.evidence_id?.startsWith(attempt.id + ':atom:')))) continue
        // 不拼接不同来源、时刻或端口的状态，也不将主备保护本身解释为故障。
        if (!rows.every(row => row.observed_at === first.observed_at && row.source_id === first.source_id)) continue
        const states = new Map(rows.map(row => [row.predicate, row.value]))
        const disabled = states.get('interface-admin-state') === 'disabled' && states.get('interface-carrier') === 'down'
        const blocked = states.get('vlan-forwarding') === 'blocked' && states.get('aggregation-role') === 'active'
          && states.get('interface-carrier') === 'up' && states.get('interface-admin-state') === 'enabled'
          && states.get('stp-state') === 'forwarding'
        if (!disabled && !blocked) continue
        findings.push({ kind: disabled ? 'port-disabled' : 'vlan-blocked', scope: 'interface',
          ip: node.ip, deviceId: node.id, name: node.name, interface: node.interface, direction: side === 'from' ? 'out' : 'in',
          ...(link.vlan && { vlan: link.vlan }), observed_at: first.observed_at, evidence_ids: [item.id],
          message: [node.name || node.ip || node.id, node.interface, disabled ? '已停用。' : '未转发 VLAN ' + link.vlan + ' 的流量。'].join(' ') })
      }
    }
  }
  return findings
}

export function localizedFindings(report: Value) {
  if (report.identity_blocker) return []
  const items = report.items.filter((item: Value) => inRun(item, report.run_id, report.input))
  const deny = policyDenial(report.input, items)
  const stopped = items.filter((item: Value) => item.check === 'portEvidence' && item.service_observation?.state === 'stopped'
    && item.service_observation.listener === 'not-listening' && inFaultWindow(item.service_observation.observed_at, report.input))
    .map((item: Value) => ({ kind: 'service-stopped', scope: 'target', ip: report.input.target.ip,
      port: report.input.port, protocol: report.input.protocol, observed_at: item.service_observation.observed_at,
      ...(item.service_observation.exit_reason && { exit_reason: item.service_observation.exit_reason }),
      evidence_ids: [item.id], message: report.input.target.ip + ' 的服务已停止，端口 ' + report.input.port + ' 没有监听。' }))
  const routes = report.items.filter((item: Value) => sameRequest(item, report.run_id, report.input)
    && (item.execution_status === 'completed' || item.execution_status === 'failed' && item.status === 'partial'))
  return [...(deny ? [deny] : []), ...stopped, ...interfaceFindings(routes)]
}
