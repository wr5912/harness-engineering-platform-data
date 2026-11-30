import assert from 'node:assert/strict'
import test from 'node:test'
import { create } from '../src/index.ts'

const input = { source: { ip: '192.0.2.10' }, target: { ip: '192.0.2.20' }, protocol: 'tcp', port: 8080 }
const config = { connections: { master: 'ai-soc-master', graph: 'ai-soc-graph', response: 'ai-soc-response' } }

function fixture({ candidates = [{ mode: 'device', value: 'wrong', ip: '192.0.2.24' }], enabled = true } = {}) {
  const calls = []
  const workflow = create(async (server, operation, args) => {
    calls.push({ server, operation, args })
    if (operation === 'get_resp_action_defs') return { code: 200, data: [{ actionKey: 'diagnose-source-tcp', enabled, agentExecutable: true, execKind: 'DEVICE_DISPATCH', capabilityKind: 'SOURCE_TCP_PROBE' }] }
    if (operation === 'get_resp_actions_target_candidates') return { code: 200, data: candidates }
    if (operation === 'get_soc_asset_port_evidence') return { code: 200, data: { ...args, status: 'NO_RECORD' } }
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
  for (const check of ['portEvidence', 'policyEvidence', 'routeEvidence']) {
    const decision = f.invoke('loopDecision')
    assert.equal(decision.check, check)
    assert.equal(f.invoke('loopRule', decision).validated, true)
    await f.invoke('loopExecute')
    f.invoke('loopAppend')
    f.invoke('loopCandidates')
  }
  assert.deepEqual(f.calls, [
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

test('an exact source inventory miss can consult the dynamically registered SOC action directory', async () => {
  const source = { mode: 'device', value: 'current-source-action', ip: input.source.ip }
  const f = fixture({ candidates: [source] })
  delete f.shared.assets.source
  f.shared.facts.identity = { id: 'identity', check: 'unique-endpoints', endpoint_identities: {
    source: { status: 'not_found', requested: input.source },
  } }
  assert.equal((await f.invoke('endpointVerification')).endpoint_verification.source.status, 'AUTHORIZATION_REQUIRED')
  assert.equal(f.shared.assets.source, undefined)
  assert.deepEqual(f.calls.map(call => call.operation), ['get_resp_action_defs', 'get_resp_actions_target_candidates'])
})
