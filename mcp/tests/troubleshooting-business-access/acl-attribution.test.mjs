import assert from 'node:assert/strict'
import test from 'node:test'
import { create } from '../../compositions/troubleshooting-business-access/src/index.ts'
import { request, pathReply, eventReply, eventRef } from './phase-a-fixture.mjs'

// 同一明确查询窗可包含故障开始前的日志；两个用例只移动同一拒绝事件的时刻。
const input = { ...request, faultStartedAt: '2025-01-01T00:02:00.000Z', includeEventDetail: true }
const config = { connections: { graph: 'ai-soc-graph', event: 'ai-soc-event', master: 'ai-soc-master', detect: 'ai-soc-detect' } }
const policyCause = causes => causes.find(cause => cause.id === 'policy-block')
async function run(eventTime) {
  const eventTimeMs = Date.parse(eventTime), calls = []
  const observation = { ...pathReply.data.trafficEvidence.unassigned[0], action: 'block', eventTimeMs }
  const path = structuredClone(pathReply), detail = structuredClone(eventReply)
  path.data.trafficEvidence.unassigned = [observation]
  path.data.candidatePolicies[0].observations = [observation]
  detail.data.source.time = detail.data.source.ocsf.time = eventTimeMs
  detail.data.source.ocsf.unmapped.opnsense.action = 'block'
  detail.data.source.ocsf.message = 'fixture: block'
  const asset = ip => ({ ip, assetId: ip === input.source.ip ? 10 : 20, assetType: 'host' })
  const workflow = create(async (_connection, operation, args) => {
    calls.push(operation)
    switch (operation) {
      case 'list_soc_asset': return { code: 200, rows: [asset(args.ip)], total: 1 }
      case 'get_soc_asset_by_asset_id': return { code: 200, data: asset(args.assetId === 10 ? input.source.ip : input.target.ip) }
      case 'get_graph_path_evidence': return path
      case 'get_event_by_id': assert.deepEqual(args, eventRef); return detail
      case 'get_reachability_path_by_ip': return { code: 200, data: { routeOnlyPath: [], status: 'UNKNOWN' } }
      case 'get_graph_path_query': return { code: 200, data: { diagnosis: { sourceIp: args.srcIp, targetIp: args.dstIp, port: args.port, protocol: args.protocol, portEvaluated: true, verdict: 'UNKNOWN' } } }
      case 'get_soc_asset_port_evidence': return { code: 200, data: { ...args, status: 'NO_RECORD' } }
      default: assert.fail(`未预期的只读调用：${operation}`)
    }
  })
  const shared = workflow.prepare(input, config)
  const context = { runId: 'run-acl-fixture', nodeId: 'fixture', shared, signal: new AbortController().signal, call: fn => fn(), progress() {} }
  const invoke = (name, args = {}) => workflow.components[name](args, config, context)
  assert.equal(invoke('loopFirst').check, 'identity')
  const advance = async () => {
    await invoke('loopExecute'); invoke('loopAppend'); invoke('loopCandidates')
    return invoke('loopDecision')
  }
  for (const check of ['pathEvidence', 'path', 'sourceState', 'targetState', 'portEvidence']) {
    const decision = await advance()
    assert.equal(decision.route, 'rule')
    assert.equal(decision.check, check)
    assert.equal(invoke('loopRule', decision).validated, true)
  }
  const next = await advance()
  const report = invoke('loopFinalReport', { terminal: 'fixture' })
  const byCheck = check => report.items.find(fact => fact.check === check)
  const parent = byCheck('pathEvidence'), original = byCheck('path-event-detail')
  assert.equal(byCheck('portEvidence').status_detail, 'NO_RECORD')
  assert.equal(report.business_path.status, 'unknown')
  assert.deepEqual(report.path_traffic.confirmedPath, [])
  assert.equal(parent.path_traffic.flowSummary.denied, 1)
  assert.equal(original.path_fact_id, parent.id)
  assert.deepEqual(original.detail_reads, [{ ...eventRef, status: 'VERIFIED' }])
  assert.equal(original.event_detail.eventTimeMs, eventTimeMs)
  assert.equal(report.conclusion, 'inconclusive')
  assert.equal(report.active_probes_executed, false)
  assert.equal(calls.filter(operation => operation === 'get_event_by_id').length, 1)
  return { report, original, next, cause: policyCause(shared.causes), artifacts: workflow.artifacts(report) }
}

test('故障窗内：已核正向拒绝支持策略候选，报告引用原文，不确认根因', async () => {
  const { report, original, cause, artifacts } = await run('2025-01-01T00:03:00.000Z')
  assert.equal(cause.status, 'supported')
  assert.deepEqual(cause.support.evidence_ids, [original.id])
  assert.deepEqual(cause.confirmation_evidence_ids, [])
  assert.equal(policyCause(report.causes).status, 'supported')
  assert.equal(report.unified_conclusion.rootCause.statusCode, 'SUPPORTED')
  assert.deepEqual(report.unified_conclusion.rootCause.supportingFacts, [original.id])
  assert.match(report.unified_conclusion.rootCause.note, /203\.0\.113\.31.*规则 test-rule.*ai-soc-event.*get_event_by_id/)
  for (const { body } of artifacts.filter(artifact => artifact.id !== 'details')) {
    const { report: rendered } = JSON.parse(body.match(/<script id="fault-presentation-data" type="application\/json">([\s\S]*?)<\/script>/u)[1])
    const { primaryRecommendation, followupRecommendations, rootCause } = rendered.unified_conclusion
    assert.match(rootCause.note, /203\.0\.113\.31.*规则 test-rule.*ai-soc-event.*get_event_by_id/)
    assert.match(primaryRecommendation.title, /原客户端同次失败.*203\.0\.113\.31.*规则 test-rule/)
    assert.deepEqual(primaryRecommendation.evidenceRefs, [original.id])
    assert(followupRecommendations.some(step => /监听进程与服务状态/.test(step.title)))
  }
})

test('故障窗外：同一拒绝原文仍已核，但策略候选保留未知并继续原只读检查', async () => {
  const { report, next, cause } = await run('2025-01-01T00:01:00.000Z')
  assert.equal(cause.status, 'unknown')
  assert.deepEqual(cause.support.evidence_ids, [])
  assert.equal(policyCause(report.causes).status, 'unknown')
  assert.equal(report.unified_conclusion.rootCause.statusCode, 'UNKNOWN')
  assert.equal(next.route, 'rule')
  assert.equal(next.check, 'policyEvidence')
  assert.match(report.unified_conclusion.primaryRecommendation.title, /监听进程与服务状态/)
})
