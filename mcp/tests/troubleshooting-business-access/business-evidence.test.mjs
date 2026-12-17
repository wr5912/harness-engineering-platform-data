import test from 'node:test'
import assert from 'node:assert/strict'
import {
  assessBusinessSupport, candidateNetworkPath, candidatePolicyFacts, enrichBusinessConclusion, flowFacts,
  latestState, pathFacts, policyFacts, portFacts, selectBusinessEvidence,
} from '../../compositions/troubleshooting-business-access/src/business-evidence.ts'

// 离线合同样本：保留移交证据中的响应形状与业务边界；无生产地址、原请求或网络调用。
const input = { source: { ip: '192.0.2.10', assetId: 1 }, target: { ip: '198.51.100.10', assetId: 2 }, port: 8080, protocol: 'tcp' }
const run_id = 'run-test'
const tuple = { sourceIp: input.source.ip, targetIp: input.target.ip, port: input.port, protocol: input.protocol }
const port = { ip: input.target.ip, port: input.port, protocol: input.protocol, status: 'NO_RECORD', recordedAt: null, source: null, service: null }
const check = (name, fact, extra = {}) => ({ ...fact, id: `fact-${name}`, check: name, run_id, execution_status: 'completed', ...extra })
const candidate = (id, status = 'unknown') => ({ id, title: ({ 'target-offline': '目标离线', 'policy-block': '策略阻挡', 'link-abnormal': '链路异常' })[id], status })
const target = () => latestState('target', { ...input.target, online: 'offline', stateEvidence: {
  timeBasis: 'DATABASE_LOCAL', evaluatedAt: '2026-11-23T15:08:49.302843', online: 'offline',
  signals: [{ source: 'PROBE_OR_COLLECTION_CONFIRMATION', observedAt: '2026-11-23T15:03:53.463271', validity: 'CURRENT', supportsOnline: false }],
} }, input.target)
const previous = { currentStatus: 'UNKNOWN(未知)', rootCause: { status: 'UNKNOWN(未知)', statusCode: 'UNKNOWN', title: '根因尚未确认', supportingFacts: [] },
  primaryRecommendation: { recommendationId: 'R1', title: '补齐证据' } }

function logs(actions) {
  return actions.map((action, index) => ({ srcIp: input.source.ip, dstIp: input.target.ip, dstPort: 8080, protocol: 'TCP', action, id: `record-${index}` }))
}

test('同一 Run 的最新有效流量窗无命中时，报告可以生成并保留此前的独立证据', () => {
  const older = check('pathEvidence', { path_traffic: { flowSummary: { exact: 2, allowed: 2, denied: 0 } } }, { id: 'older-window' })
  const latest = check('pathEvidence', { path_traffic: { flowSummary: { exact: 0, allowed: 0, denied: 0 } } }, { id: 'latest-window' })
  const report = { run_id, input, items: [older, latest], causes: [] }
  assert.equal(selectBusinessEvidence(report).flow_summary, null)
  const enriched = enrichBusinessConclusion(report, previous)
  assert.equal(enriched.currentStatus, '尚未核实该连接是否失败')
  assert.equal(enriched.primaryRecommendation, previous.primaryRecommendation)
  assert.equal(report.items[0], older)

  const incomplete = { ...report, items: [older, { ...latest, status: 'partial' }] }
  assert.deepEqual(selectBusinessEvidence(incomplete).flow_summary, { count: 2, passed_count: 2, failed_count: 0 })
  assert.match(enrichBusinessConclusion(incomplete, previous).currentStatus, /SOC 已核日志 2 条/)
})

test('同 Run 流量窗按保存序号选取，报告按节点及文本 ID 排序仍取得最新结果', () => {
  const older = check('pathEvidence', { path_traffic: { flowSummary: { exact: 2, allowed: 2, denied: 0 } } },
    { id: `${run_id}:path:9`, node_id: 'path' })
  const latest = check('pathEvidence', { path_traffic: { flowSummary: { exact: 0, allowed: 0, denied: 0 } } },
    { id: `${run_id}:evidence-loop:10`, node_id: 'evidence-loop' })
  const byId = [older, latest].sort((a, b) => a.id.localeCompare(b.id))
  assert.equal(byId[0], latest)
  const report = { run_id, input, items: byId, causes: [] }
  assert.equal(selectBusinessEvidence(report).path_traffic, latest.path_traffic)
  assert.equal(selectBusinessEvidence(report).flow_summary, null)
  assert.equal(enrichBusinessConclusion(report, previous).currentStatus, '尚未核实该连接是否失败')
})

test('目标离线记录可支持本次报告候选，但不填观测时区、不确认故障因果', () => {
  const facts = target()
  assert.equal(facts.online, 'offline')
  assert.equal(facts.atoms.length, 1)
  assert.equal(facts.atoms[0].observed_at, null)
  assert.equal(facts.source_observations[0].observedAt, '2026-11-23T15:03:53.463271')
  const observed = check('target-soc-state', facts)
  const report = { run_id, input, items: [observed], causes: [candidate('target-offline')] }
  assert.equal(assessBusinessSupport(report)[0].status, 'supported')
  const enriched = enrichBusinessConclusion(report, previous)
  assert.equal(enriched.rootCause.statusCode, 'SUPPORTED')
  assert.deepEqual(enriched.rootCause.supportingFacts, [observed.id])
  assert.match(enriched.currentStatus, /SOC最新记录目标离线.*当前连接待核实/)
  for (const invalid of [{ run_id: 'saved-other-run' }, { execution_status: 'not_executed' }, { status: 'partial' }, { assetId: 99 }]) {
    assert.equal(assessBusinessSupport({ ...report, items: [{ ...observed, ...invalid }] })[0].status, 'unknown')
  }
  assert.equal(assessBusinessSupport({ ...report, scope: { time: { query_window: { from: '2026-11-22T00:00:00Z', to: '2026-11-22T01:00:00Z' } } } })[0].status, 'unknown')
  assert.deepEqual(assessBusinessSupport({ ...report, causes: [candidate('target-offline', 'conflict')] }), [candidate('target-offline', 'conflict')])
  assert.equal(assessBusinessSupport({ ...report, items: [observed, check('target-soc-state', latestState('target', { ...input.target, online: 'online' }, input.target))] })[0].status, 'unknown')
  assert.equal(latestState('target', { ...input.target, online: 'offline', stateEvidence: { online: 'online' } }, input.target).atoms.length, 0)
  assert.equal(latestState('target', { ...input.target, online: false, status: 'PARTIAL' }, input.target).atoms.length, 0)
})

test('同资产的 SOC 当前可达记录可排除本轮目标离线，过期心跳与历史窗不改变该证据的适用范围', () => {
  const signal = { source: 'PROBE_OR_COLLECTION_CONFIRMATION', outcome: 'reachable', validity: 'CURRENT',
    observedAt: '2026-11-27T18:05:20.118321', validUntil: '2026-11-27T18:20:20.118321', supportsOnline: true }
  const upstream = { ...input.target, online: 'online', stateEvidence: {
    timeBasis: 'DATABASE_LOCAL', evaluatedAt: '2026-11-27T18:07:25.371543', online: 'online',
    signals: [signal, { source: 'AGENT_HEARTBEAT', validity: 'EXPIRED', observedAt: '2026-11-10T08:57:59.298349', supportsOnline: false }],
  } }
  const makeReport = reply => ({ run_id, input, items: [check('target-soc-state', latestState('target', reply, input.target)),
    check('portEvidence', portFacts(port, input))], causes: [candidate('target-offline'), candidate('service-not-listening')] })
  const report = makeReport(upstream)
  const [device, service] = assessBusinessSupport(report)
  assert.equal(device.status, 'refuted')
  assert.deepEqual(device.refutation.evidence_ids, ['target-current-probe'])
  assert.equal(service.status, 'unknown')
  assert.equal(report.items[0].source_observations[0].observedAt, signal.observedAt)
  assert.equal(report.items[0].source_observations[1].validity, 'EXPIRED')
  for (const delta of [{ validUntil: '2026-11-27T18:06:20.118321' }, { validity: 'EXPIRED' },
    { outcome: 'unreachable' }, { observedAt: null }]) {
    const invalid = { ...upstream, stateEvidence: { ...upstream.stateEvidence, signals: [{ ...signal, ...delta }] } }
    assert.equal(assessBusinessSupport(makeReport(invalid))[0].status, 'unknown')
  }
  const contradictingProbe = { ...signal, outcome: 'unreachable', supportsOnline: false }
  assert.equal(assessBusinessSupport(makeReport({ ...upstream,
    stateEvidence: { ...upstream.stateEvidence, signals: [signal, contradictingProbe] },
  }))[0].status, 'unknown')
  assert.equal(assessBusinessSupport(makeReport({ ...upstream, assetId: 99 }))[0].status, 'unknown')
  assert.equal(assessBusinessSupport({ ...report, scope: { time: { query_window: {
    from: '2026-11-25T00:00:00Z', to: '2026-11-25T01:00:00Z',
  } } } })[0].status, 'unknown')
})

test('SOC 当前有效的不可达探测可确认本次离线观测，不能独立确认访问根因', () => {
  const signal = { source: 'PROBE_OR_COLLECTION_CONFIRMATION', validity: 'CURRENT', outcome: 'unreachable',
    supportsOnline: false, observedAt: '2026-11-30T14:30:18.489917', validUntil: '2026-11-30T14:45:18.489917' }
  const upstream = { ...input.target, online: 'offline', stateEvidence: { timeBasis: 'DATABASE_LOCAL',
    evaluatedAt: '2026-11-30T14:32:47.834127', online: 'offline', signals: [signal] } }
  const facts = latestState('target', upstream, input.target)
  assert.ok(facts.atoms.some(atom => atom.id === 'target-current-probe' && atom.value === false))
  assert.ok(!facts.gaps.some(gap => /缺少可核的当前状态信号/u.test(gap.reason)))
  const report = { run_id, input, items: [check('target-soc-state', facts)], causes: [candidate('target-offline')] }
  const [cause] = assessBusinessSupport(report)
  assert.equal(cause.status, 'supported')
  assert.match(cause.message, /当前有效.*不可达/u)
  assert.notEqual(enrichBusinessConclusion(report, previous).rootCause.statusCode, 'CONFIRMED')
  const expired = { ...upstream, stateEvidence: { ...upstream.stateEvidence, evaluatedAt: '2026-11-30T14:45:19.000000' } }
  assert.ok(!latestState('target', expired, input.target).atoms.some(atom => atom.id === 'target-current-probe'))
})

test('精确流量去重并保留不同动作，不同目的项、失败及未知动作不伪造成因果或零匹配', () => {
  const [pass, deny, unset] = logs(['pass', 'reject', 'unset'])
  const reordered = Object.fromEntries(Object.entries(pass).reverse())
  const facts = flowFacts({ ...tuple, status: 'AVAILABLE', exact: [pass, deny, unset], destination: [reordered, { ...pass, srcIp: '192.0.2.20' }, { ...deny, dstPort: 22 }] }, input)
  assert.deepEqual(facts.flow_summary, { count: 3, passed_count: 1, failed_count: 1 })
  assert.deepEqual(facts.atoms, [])
  assert.match(facts.gaps[0].reason, /动作未确认/)
  for (const malformed of [{ status: 'AVAILABLE' }, { status: 'AVAILABLE', destination: [], exact: [{ ...pass, srcIp: '192.0.2.20' }] },
    { status: 'PARTIAL', destination: [], exact: [] }, { status: 'AVAILABLE', destination: [], exact: [], truncated: true }]) {
    assert.equal(flowFacts(malformed, input).flow_summary, undefined)
  }
  const empty = flowFacts({ status: 'AVAILABLE', exact: [], destination: [] }, input)
  assert.deepEqual(empty.flow_summary, { count: 0, passed_count: 0, failed_count: 0 })
  assert.match(empty.gaps[0].reason, /不证明放行、阻断/)
  const report = { run_id, input, items: [check('policyEvidence', facts)], causes: [candidate('policy-block')] }
  assert.equal(assessBusinessSupport(report)[0].status, 'unknown')
  assert.match(enrichBusinessConclusion(report, previous).currentStatus, /同时有放行和阻断记录.*当前连接待核实/)
  assert.equal(selectBusinessEvidence({ ...report, items: [check('policyEvidence', facts, { run_id: 'other' })] }).flow_summary, null)
})

test('目标端口无记录只作缺口，端口或资产错绑、失败和截断均不产监听证据', () => {
  const injected = [{ id: 'fake', object_id: `pair:${input.source.ip}->${input.target.ip}`, predicate: 'listener-state', value: 'not-listening', observed_at: '2026-11-22T00:00:00Z', applicability: 'applicable', result: 'observed', provenance_verified: true }]
  const noRecord = portFacts(port, input, injected)
  assert.equal(noRecord.status_detail, 'NO_RECORD')
  assert.deepEqual(noRecord.atoms, [])
  assert.match(noRecord.message, /暂无.*端口记录/)
  for (const invalid of [{ complete: false }, { port: 9999 }, { assetId: 99 }, { protocol: 'udp' }, { ip: undefined }]) {
    const bad = portFacts({ ...port, ...invalid }, input, injected)
    assert.notEqual(bad.status_detail, 'NO_RECORD')
    assert.deepEqual(bad.atoms, [])
  }
  assert.equal(portFacts({ ...port, status: 'LISTENING' }, input).atoms.at(-1).value, 'listening')
  assert.equal(portFacts({ ...port, status: 'LISTENING' }, input, injected).atoms.length, 0)
})

test('路径模型保留首跳缺口和 NAT 边界；只有明确顺序才逐段投影链路', () => {
  const partial = pathFacts({ diagnosis: { ...tuple, verdict: 'UNKNOWN', reachable: false, gaps: ['待核实实际首跳', { reason: '缺少目的路由' }] } }, input)
  assert.equal(partial.business_path.complete, false)
  assert.equal(partial.business_path.status, 'unknown')
  assert.match(partial.message, /首跳.*目的路由/)
  assert.deepEqual(partial.atoms, [])
  const model = { ...tuple, routeOnlyPath: [{ deviceId: 'swA', name: '交换机A' }], reachable: true, verdict: 'REACHABLE', edges: [{ from: 'asset:1', to: 'swA', status: 'down', interface: 'eth0' }] }
  const complete = pathFacts(model, input)
  assert.equal(complete.business_path.complete, true)
  assert.deepEqual(complete.link_checks.map(check => check.status), ['abnormal', 'unknown'])
  assert.equal(complete.link_checks[0].interface, 'eth0')
  for (const invalid of [{ routeOnlyPath: ['swA', 'swA'] }, { sourceIp: '192.0.2.20' }, { truncated: true }, { natApplied: true }]) {
    const bad = pathFacts({ ...model, ...invalid }, input)
    assert.equal(bad.business_path.complete, false)
    assert.deepEqual(bad.devices, [])
    assert.deepEqual(bad.link_checks, [])
  }
  const report = { run_id, input, items: [check('configuration-path', complete)], causes: [candidate('link-abnormal')] }
  assert.equal(assessBusinessSupport(report)[0].status, 'supported')
  const partialPath = { ...report, items: [check('configuration-path', complete, { status: 'partial', execution_status: 'failed', request_attempts: [
    { name: 'get_reachability_path_by_ip', status: 'completed', response_received: true },
    { name: 'get_reachability_acl_hit', status: 'failed', response_received: false },
  ] })] }
  assert.equal(selectBusinessEvidence(partialPath).business_path.complete, true)
  assert.equal(assessBusinessSupport(partialPath)[0].status, 'unknown')
})

test('路径回执的外层对象不一致时，内层配置判定不能支撑阻断候选', () => {
  const upstream = { ...tuple, routeOnlyPath: ['swA'], diagnosis: { ...tuple, portEvaluated: true, verdict: 'DENY' } }
  const supported = pathFacts(upstream, input)
  assert.equal(supported.atoms[0]?.predicate, 'path-verdict')
  const mismatch = pathFacts({ ...upstream, targetIp: '198.51.100.20' }, input)
  assert.equal(mismatch.business_path.complete, false)
  assert.deepEqual(mismatch.atoms, [])
  const report = { run_id, input, items: [check('configuration-path', mismatch)], causes: [candidate('policy-block')] }
  assert.equal(assessBusinessSupport(report)[0].status, 'unknown')
})

test('单对分析候选分段保留相邻接口与来源，互不串接，也不能确认故障段', () => {
  const upstream = { diagnosis: { ...tuple, verdict: 'UNKNOWN' }, networkPath: {
    deviceLabels: { 'asset:1': '客户端', swA: '接入交换机A', swB: '接入交换机B', 'asset:2': '服务器' },
    candidates: [{ complete: false, sections: [
      { steps: [{ from: 'asset:1', to: 'swA', fromPort: 'Ethernet1', toPort: 'GE1/0/2', evidence: 'MAC_LEARNING' }] },
      { steps: [{ from: 'swB', to: 'asset:2', fromPort: 'GE1/0/7', evidence: 'MAC_LEARNING' }] },
    ], firewallVids: ['swA', 'unrelated'] }], gaps: ['缺少可核实的三层转发链'],
  } }
  const candidatePath = candidateNetworkPath(upstream, input)
  assert.equal(candidatePath.candidates[0].complete, false)
  assert.deepEqual(candidatePath.candidates[0].sections.map(section => section.steps.map(step => [step.from.name, step.to.name])),
    [[['客户端', '接入交换机A']], [['接入交换机B', '服务器']]])
  assert.equal(candidatePath.candidates[0].sections[0].steps[0].fromPort, 'Ethernet1')
  assert.equal(candidatePath.candidates[0].sections[0].steps[0].evidence, 'MAC_LEARNING')
  assert.deepEqual(candidatePath.devices.map(device => device.id), ['swA'])
  assert.equal(candidateNetworkPath({ ...upstream, diagnosis: { ...upstream.diagnosis, port: 443 } }, input), undefined)
  const item = check('configuration-path', { ...pathFacts({}, input), candidate_path: candidatePath })
  const report = { run_id, input, items: [item], causes: [candidate('link-abnormal')] }
  assert.equal(assessBusinessSupport(report)[0].status, 'unknown')
  assert.equal(selectBusinessEvidence(report).candidate_path.candidates.length, 1)
  assert.match(enrichBusinessConclusion(report, previous).primaryRecommendation.title, /首跳.*三层/u)
})

test('候选配置不确认设备顺序或生效；逐设备策略缺口保持未知', () => {
  const candidateFacts = candidatePolicyFacts({ status: 'AVAILABLE', sameSessionConfirmed: false,
    trafficEvidence: { gaps: ['旁路日志仅在自己的查询窗内可见'] },
    candidatePolicies: [{ deviceId: 'swA', deviceName: '交换机A', configuration: { verdict: 'DENY', unreadableCount: 1 } }] })
  assert.equal(candidateFacts.candidate_policy_checks[0].status, 'unknown')
  assert.deepEqual(candidateFacts.atoms, [])
  assert.match(candidateFacts.gaps[0].reason, /旁路日志/)
  const devices = [{ id: 'swA', name: '交换机A', ip: '' }, { id: 'swB', name: '交换机B', ip: '' }]
  const policy = policyFacts({ ...tuple, hops: [{ deviceId: 'swA', verdict: 'DENY' }] }, devices, input)
  assert.deepEqual(policy.policy_checks.map(check => check.status), ['abnormal', 'unknown'])
  assert.equal(policy.atoms[0].observed_at, null)
  assert.match(policy.gaps[0].reason, /部分.*不能.*完整/)
  assert.deepEqual(policyFacts({ ...tuple, hops: [{ deviceId: 'swA', verdict: 'NO_RULE' }] }, devices, input).atoms, [])
  assert.deepEqual(policyFacts({ ...tuple, protocol: 'udp', hops: [{ deviceId: 'swA', verdict: 'DENY' }] }, devices, input).atoms, [])
  assert.deepEqual(policyFacts({ ...tuple, hops: [{ deviceId: 'swA', verdict: 'DENY' }, { deviceId: 'swA', verdict: 'PERMIT' }] }, devices, input).atoms, [])
})

test('交接主场景并列显示99条放行、目标离线和NO_RECORD，身份首建议不可被覆盖', () => {
  const items = [check('target-soc-state', target()), check('portEvidence', portFacts(port, input)),
    check('policyEvidence', flowFacts({ status: 'AVAILABLE', exact: logs(Array.from({ length: 99 }, () => 'pass')), destination: [] }, input)),
    check('configuration-path', pathFacts({ diagnosis: { ...tuple, verdict: 'UNKNOWN', gaps: ['实际首跳待核查'] } }, input))]
  const report = { run_id, input, items, causes: [candidate('target-offline'), candidate('policy-block')] }
  const out = enrichBusinessConclusion(report, previous)
  assert.deepEqual(selectBusinessEvidence(report).flow_summary, { count: 99, passed_count: 99, failed_count: 0 })
  assert.equal(out.rootCause.statusCode, 'SUPPORTED')
  assert.match(out.currentStatus, /有放行记录.*目标离线.*暂无目标端口记录.*当前连接待核实/)
  assert.match(out.primaryRecommendation.title, /监听进程与服务状态/)
  assert.deepEqual(out.primaryRecommendation.evidenceRefs, ['fact-portEvidence'])
  assert.ok(out.followupRecommendations.some(item => /实际首跳/.test(item.title)))
  const identity = { recommendationId: 'endpoint-identity', title: '先确认源端身份' }
  const blocked = { ...report, identity_blocker: { kind: 'endpoint-identity-ambiguity', sides: ['source'] } }
  assert.equal(enrichBusinessConclusion(blocked, { ...previous, primaryRecommendation: identity }).primaryRecommendation, identity)
  assert.equal(enrichBusinessConclusion(blocked, previous).primaryRecommendation, previous.primaryRecommendation)
  assert.equal(enrichBusinessConclusion(report, { ...previous, primaryRecommendation: identity }).primaryRecommendation, identity)
  const confirmed = { ...previous, currentStatus: '已确认', rootCause: { statusCode: 'CONFIRMED', title: '已确认真实原因', supportingFacts: ['source-record'] } }
  assert.deepEqual(enrichBusinessConclusion(report, confirmed).rootCause, confirmed.rootCause)
})

test('建议绑定同 Run 的设备行和路径来源，不因 IP 相同混入其他候选', () => {
  const object = '边界防火墙（198.51.100.31）'
  const policies = check('pathEvidence', { candidate_policy_checks: [
    { object: '台账防火墙（198.51.100.31）', count: 0 }, { object, count: 2 },
  ] })
  const path = check('configuration-path', pathFacts({ ...tuple, gaps: ['实际首跳待核查'] }, input))
  const route = check('routeEvidence', { evidence: { status: 'CANDIDATES', candidates: [{}] } })
  const foreignRoute = { ...route, id: 'previous-route', run_id: 'another-run' }
  const report = { run_id, input, items: [policies, path, route, foreignRoute], causes: [candidate('policy-block')] }
  const { primaryRecommendation, followupRecommendations, rootCause } = enrichBusinessConclusion(report, previous)
  assert.deepEqual(primaryRecommendation.evidenceRefs, [policies.id])
  assert.deepEqual(primaryRecommendation.evidenceObjects, [{ factId: policies.id, kind: 'candidate_policy_checks', object }])
  assert.deepEqual(followupRecommendations[0].evidenceRefs, [path.id, route.id])
  assert.equal(rootCause.statusCode, 'UNKNOWN')
})
