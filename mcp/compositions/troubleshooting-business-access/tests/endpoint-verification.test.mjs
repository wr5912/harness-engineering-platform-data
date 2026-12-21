import assert from 'node:assert/strict'
import test from 'node:test'
import { create } from '../src/index.ts'

const input = { source: { ip: '192.0.2.10' }, target: { ip: '192.0.2.20' }, protocol: 'tcp', port: 8080 }
const config = { connections: { master: 'ai-soc-master', graph: 'ai-soc-graph', response: 'ai-soc-response' } }

function fixture({ candidates = [{ mode: 'device', value: 'wrong', ip: '192.0.2.24' }], enabled = true, action = {}, networkPath, routeError, route, graphError } = {}) {
  const calls = []
  const workflow = create(async (server, operation, args) => {
    calls.push({ server, operation, args })
    if (operation === 'get_resp_action_defs') return { code: 200, data: [{ actionKey: 'diagnose-source-tcp', enabled, agentExecutable: true, execKind: 'DEVICE_DISPATCH', capabilityKind: 'SOURCE_TCP_PROBE', ...action }] }
    if (operation === 'get_resp_actions_target_candidates') return { code: 200, data: candidates }
    if (operation === 'get_soc_asset_port_evidence') return { code: 200, data: { ...args, status: 'NO_RECORD' } }
    if (operation === 'get_reachability_path_by_ip') {
      if (routeError) throw new Error(routeError)
      return { code: 200, data: route ?? { verdict: 'UNKNOWN' } }
    }
    if (operation === 'get_graph_path_query' && graphError) throw new Error(graphError)
    if (operation === 'get_graph_path_query') return { code: 200, data: { diagnosis: { sourceIp: args.srcIp, targetIp: args.dstIp,
      protocol: args.protocol, port: args.port, verdict: 'UNKNOWN' }, networkPath } }
    if (operation === 'get_reachability_acl_hit') return { code: 200, data: { ...args, hops: [
      { deviceId: args.devices, verdict: 'DENY', ruleId: 'rule-7' },
    ] } }
    if (operation === 'get_reachability_policy_flow_evidence') return { code: 200, data: { ...args, dstPort: args.port, status: 'AVAILABLE', exact: [], destination: [] } }
    if (operation === 'get_reachability_route_candidates') return { code: 200, data: { status: 'UNKNOWN', candidates: [] } }
    assert.fail(`Unexpected operation ${operation}`)
  })
  const shared = workflow.prepare(input, config)
  shared.assets = { source: { ...input.source, assetId: 10 }, target: { ...input.target, assetId: 20 } }
  shared.facts.port = { id: 'port', check: 'portEvidence', status_detail: 'NO_RECORD', execution_status: 'completed', gaps: [], raw_receipt_refs: [] }
  const context = { runId: 'r', nodeId: 'verify', shared, signal: new AbortController().signal, progress() {}, call: fn => fn() }
  return { calls, shared, invoke: (name, args = {}) => workflow.components[name](args, config, context) }
}

test('单对路径可在配置查询失败后保留分段，只核对候选段上的防火墙配置', async () => {
  const f = fixture({ routeError: '路由数据源读取失败', networkPath: { candidates: [{ complete: false,
    sections: [{ steps: [{ from: 'asset:10', to: 'asset:30', evidence: 'MAC_LEARNING' }] }],
    firewallVids: ['asset:30', 'asset:40'],
  }] } })
  const path = await f.invoke('path')
  assert.equal(path.candidate_path.candidates[0].sections.length, 1)
  assert.equal(path.business_path.complete, false)
  assert.equal(path.request_attempts[0].error, '路由数据源读取失败')
  assert.equal(path.candidate_policy_checks[0].ruleId, 'rule-7')
  assert.equal(path.policy_checks, undefined)
  assert.deepEqual(path.atoms, [])
  assert.equal(f.calls.at(-1).args.devices, '30')
})

test('NO_RECORD schedules a bounded runtime lookup and records distinct source and target gaps', async () => {
  const f = fixture()
  f.shared.diagnostic_loop.attempts = {}
  for (const cause of f.shared.causes) cause.status = 'refuted'
  const decision = f.invoke('loopDecision')
  assert.equal(decision.check, 'endpointVerification')
  assert.equal(f.invoke('loopRule', decision).validated, true)
  await f.invoke('loopExecute')
  f.invoke('loopAppend')
  f.invoke('loopCandidates')
  const fact = Object.values(f.shared.facts).find(item => item.check === 'endpointVerification')
  assert.equal(fact.endpoint_verification.source.status, 'NO_ELIGIBLE_DEVICE')
  assert.equal(fact.endpoint_verification.target.status, 'LOCAL_BINDING_CHECK')
  assert.deepEqual(f.calls.map(call => call.operation), ['get_resp_action_defs', 'get_resp_actions_target_candidates'])
  assert.deepEqual(f.calls[1].args, { actionKey: 'diagnose-source-tcp' })
  const report = f.invoke('loopFinalReport')
  assert.deepEqual(report.endpoint_verification, fact.endpoint_verification)
  assert.equal(report.active_probes_executed, false)
})

test('exact inventory misses retain port, policy and route reads for a complete IP connection', async () => {
  const f = fixture()
  f.shared.assets = {}
  delete f.shared.facts.port
  f.shared.facts.identity = { id: 'identity', check: 'unique-endpoints', endpoint_identities: {
    source: { status: 'not_found', requested: input.source }, target: { status: 'not_found', requested: input.target },
  } }
  f.shared.diagnostic_loop.last = { check: 'identity', result: { ready: false } }
  for (const check of ['path', 'portEvidence', 'policyEvidence', 'routeEvidence']) {
    const decision = f.invoke('loopDecision')
    assert.equal(decision.check, check)
    assert.equal(f.invoke('loopRule', decision).validated, true)
    await f.invoke('loopExecute')
    f.invoke('loopAppend')
    f.invoke('loopCandidates')
  }
  assert.deepEqual(f.calls, [
    { server: 'ai-soc-graph', operation: 'get_reachability_path_by_ip', args: { srcIp: input.source.ip, dstIp: input.target.ip } },
    { server: 'ai-soc-graph', operation: 'get_graph_path_query', args: { srcIp: input.source.ip, dstIp: input.target.ip, protocol: 'tcp', port: 8080, includeNetworkPath: true } },
    { server: 'ai-soc-master', operation: 'get_soc_asset_port_evidence', args: { ip: input.target.ip, protocol: 'tcp', port: 8080 } },
    { server: 'ai-soc-graph', operation: 'get_reachability_policy_flow_evidence', args: { srcIp: input.source.ip, dstIp: input.target.ip, protocol: 'tcp', port: 8080 } },
    { server: 'ai-soc-graph', operation: 'get_reachability_route_candidates', args: { srcIp: input.source.ip, dstIp: input.target.ip } },
  ])
  const report = f.invoke('loopFinalReport')
  assert.equal(report.items.find(x => x.check === 'portEvidence')?.status_detail, 'NO_RECORD')
  assert.equal(report.items.find(x => x.check === 'policyEvidence')?.flow_summary?.count, 0)
  const route = report.items.find(x => x.check === 'routeEvidence')
  assert.equal(route?.execution_status, 'completed')
  assert.deepEqual(route.evidence, { status: 'UNKNOWN', candidates: [] })
})

test('an exact SOC inventory miss still selects the capability pool without inventing an asset', async () => {
  const f = fixture()
  delete f.shared.facts.port
  delete f.shared.assets.target
  f.shared.facts.identity = { id: 'identity', check: 'unique-endpoints', endpoint_identities: {
    target: { status: 'not_found', requested: input.target },
  } }
  for (const cause of f.shared.causes) cause.status = 'refuted'
  const decision = f.invoke('loopDecision')
  assert.equal(decision.check, 'endpointVerification')
  assert.equal(f.invoke('loopRule', decision).validated, true)
  await f.invoke('loopExecute')
  f.invoke('loopAppend')
  const fact = Object.values(f.shared.facts).find(item => item.check === 'endpointVerification')
  assert.equal(fact.endpoint_verification.target.status, 'LOCAL_BINDING_CHECK')
  assert.equal(f.shared.assets.target, undefined)
  assert.deepEqual(f.calls.map(call => call.operation), ['get_resp_action_defs', 'get_resp_actions_target_candidates'])
})

test('a single matching source is eligible, duplicate exact matches leave the source ambiguous', async () => {
  const source = { mode: 'device', value: 'source', ip: input.source.ip }
  const f = fixture({ candidates: [source, { mode: 'device', value: 'other', ip: input.target.ip }] })
  assert.equal((await f.invoke('endpointVerification')).endpoint_verification.source.status, 'AUTHORIZATION_REQUIRED')
  const duplicate = fixture({ candidates: [source, { ...source, value: 'different' }] })
  assert.equal((await duplicate.invoke('endpointVerification')).endpoint_verification.source.status, 'AMBIGUOUS_DEVICE')
  const disabled = fixture({ enabled: false })
  assert.equal((await disabled.invoke('endpointVerification')).endpoint_verification.source.status, 'NO_REGISTERED_PROVIDER')
  assert.equal(disabled.calls.length, 1)
})

test('台账查询失败后仍获取原请求的独立来源和源端候选', async () => {
  const f = fixture({ candidates: [{ mode: 'device', value: 'current-source-action', ip: input.source.ip }] })
  f.shared.assets = {}
  f.shared.facts = { identity: { id: 'identity', check: 'unique-endpoints',
    endpoint_identities: { source: { status: 'failed', requested: input.source }, target: { status: 'failed', requested: input.target } } } }
  f.shared.diagnostic_loop.last = { check: 'identity', result: { ready: false } }
  assert.equal(f.invoke('loopDecision').check, 'path')
  f.shared.facts.port = { id: 'port', check: 'portEvidence', execution_status: 'failed' }
  const verified = await f.invoke('endpointVerification')
  assert.equal(verified.endpoint_verification.source.status, 'AUTHORIZATION_REQUIRED')
  assert.deepEqual(f.calls.map(call => call.operation), ['get_resp_action_defs', 'get_resp_actions_target_candidates'])
  assert.deepEqual(f.shared.assets, {})
})

test('an exact source inventory miss can consult the dynamically registered SOC action directory', async () => {
  const source = { mode: 'device', value: 'current-source-action', ip: input.source.ip, assetId: 47 }
  const f = fixture({ candidates: [source] })
  delete f.shared.assets.source
  f.shared.facts.identity = { id: 'identity', check: 'unique-endpoints', endpoint_identities: {
    source: { status: 'not_found', requested: input.source },
  } }
  const original = (await f.invoke('endpointVerification')).endpoint_verification.source
  assert.equal(original.status, 'AUTHORIZATION_REQUIRED')
  assert.equal(Object.hasOwn(original, 'assetId'), false)
  assert.equal(f.shared.assets.source, undefined)
  assert.deepEqual(f.calls.map(call => call.operation), ['get_resp_action_defs', 'get_resp_actions_target_candidates'])
})

test('精确路径查询超时不抹掉已知设备，也不阻断该设备的配置核查。鉴权拒绝时停止同一来源', async () => {
  const route = { routeOnlyPath: [{ id: 30, name: '交换机' }] }
  const f = fixture({ route, graphError:'400 fixture timeout' })
  const path = await f.invoke('path')
  assert.equal(path.business_path.complete,true)
  assert.equal(path.policy_checks[0].ruleId,'rule-7')
  assert.ok(path.request_attempts.some(row=>row.status==='failed' && row.error.includes('400')))
  const denied = fixture({route, graphError:'403 forbidden'})
  await denied.invoke('path')
  assert.equal(denied.calls.some(item=>item.operation==='get_reachability_acl_hit'),false)
  const unauthenticated = fixture({routeError:'401 unauthorized'})
  await unauthenticated.invoke('path')
  assert.equal(unauthenticated.calls.length,1)
})

test('源端动作已删除、仅模拟或同 IP 换设备时不得派发，不从设备目录反推受核资产', async () => {
  const candidate = { mode: 'device', value: 'src', ip: input.source.ip, assetId: '10' }
  for (const action of [{ simulated: true }, { delFlag: 1 }, { delFlag: '1' }]) {
    const f = fixture({ action, candidates: [candidate] })
    assert.equal((await f.invoke('endpointVerification')).endpoint_verification.source.status, 'NO_REGISTERED_PROVIDER')
    assert.equal(f.calls.length, 1)
  }
  for (const id of [10, '10', 11, '11', 'invalid']) {
    const f = fixture({ action: { simulated: false, delFlag: '0' }, candidates: [{ ...candidate, assetId: id }] })
    const source = (await f.invoke('endpointVerification')).endpoint_verification.source
    assert.equal(source.assetId, 10)
    assert.equal(source.status, String(id) === '10' ? 'AUTHORIZATION_REQUIRED' : 'AMBIGUOUS_DEVICE')
    assert.equal(Object.hasOwn(source, 'requires_ssh'), false)
  }
})
