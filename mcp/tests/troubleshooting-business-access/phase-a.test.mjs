import assert from 'node:assert/strict'
import test from 'node:test'
import { create } from '../../compositions/troubleshooting-business-access/src/index.ts'
import { request, pathReply, eventReply, eventRef } from './phase-a-fixture.mjs'

const config = { connections: { graph: 'ai-soc-graph', event: 'ai-soc-event', master: 'ai-soc-master', detect: 'ai-soc-detect' } }
function setup({ includeEventDetail, path = pathReply, detail = eventReply, policy = { code: 200, data: { status: 'UNAVAILABLE' } }, input = request } = {}) {
  const calls = [], checkpoints = []
  const soc = async (connection, operation, args) => {
    calls.push({ connection, operation, args })
    switch (operation) {
      case 'list_soc_asset': return { code: 200, total: 0, rows: [] }
      case 'get_graph_path_evidence': return path
      case 'get_event_by_id': return detail
      case 'get_reachability_policy_flow_evidence': return policy
      default: assert.fail(`本夹具只允许已核读请求：${operation}`)
    }
  }
  const workflow = create(soc)
  const shared = workflow.prepare({ ...input, ...(includeEventDetail ? { includeEventDetail: true } : {}) }, config)
  const context = { runId: 'run-phase-a-fixture', nodeId: 'fixture', shared, signal: new AbortController().signal,
    call: fn => fn(), progress: value => checkpoints.push(structuredClone(value)) }
  const invoke = (name, args = {}) => workflow.components[name](args, config, context)
  return { calls, checkpoints, workflow, context, invoke, shared }
}

async function readViaLoop(f) {
  assert.equal((await f.invoke('loopFirst')).check, 'identity')
  await f.invoke('loopExecute'); await f.invoke('loopAppend'); await f.invoke('loopCandidates')
  const decision = await f.invoke('loopDecision')
  assert.equal(decision.check, 'pathEvidence', '原 IP 台账未绑定不等于缺历史日志资格')
  await f.invoke('loopRule', decision)
  await f.invoke('loopExecute'); await f.invoke('loopAppend'); await f.invoke('loopCandidates')
  return f.invoke('loopFinalReport', { terminal: 'fixture' })
}

test('合成 SOC 路径回执离线重放：12 项引用去重为 6 条未归路径放行，只回读 1 条，原批准报告合同未变', async () => {
  const f = setup({ includeEventDetail: true })
  const result = await readViaLoop(f)
  assert.deepEqual(f.calls.slice(2), [
    { connection: 'ai-soc-graph', operation: 'get_graph_path_evidence', args: { srcIp: request.source.ip, dstIp: request.target.ip, protocol: 'tcp', port: 8080, probeStartMs: Date.parse(request.from), probeEndMs: Date.parse(request.to) } },
    { connection: 'ai-soc-event', operation: 'get_event_by_id', args: eventRef },
  ])
  assert.equal(result.scope.tool_pool_version, 'v1')
  assert.equal(result.active_probes_executed, false)
  assert.equal(result.conclusion, 'inconclusive')
  assert.equal(result.business_path, null)
  assert.deepEqual(result.path_traffic.confirmedPath, [])
  assert.equal(result.path_traffic.pagination.status, 'UNKNOWN')
  assert.deepEqual(result.flow_summary, { count: 6, passed_count: 6, failed_count: 0 })
  assert(result.path_traffic.observations.every(event => event.placement === 'UNASSIGNED'))
  const detail = result.items.find(fact => fact.check === 'path-event-detail')
  assert.equal(detail.event_detail.interfaceName, 'test-interface')
  assert.equal(detail.event_detail.interfaceDirection, 'outbound')
  assert.equal(detail.event_detail.ruleId, 'test-rule')
  assert.equal(detail.path_fact_id, result.items.find(fact => fact.check === 'pathEvidence').id)
  assert.equal(new Set(result.raw_receipts.map(receipt => receipt.id)).size, result.raw_receipts.length)
  assert.match(result.unified_conclusion.currentStatus, /仅确认到观察设备 203\.0\.113\.31/)
  assert.match(result.unified_conclusion.primaryRecommendation.title, /是否收到该连接或返回响应/)
  const artifacts = f.workflow.artifacts(result)
  assert.deepEqual(artifacts.map(item => item.id), ['report', 'details', 'chat'])
  assert.equal(JSON.parse(artifacts[1].body).path_traffic.observations.length, 6)
})

test('独立原文 403、策略流 UNAVAILABLE 不消灭合法路径事实；按需回读且不触发搜索', async () => {
  const f = setup({ includeEventDetail: true, detail: { isError: true, _meta: { 'io.deepseek.dsh/openapi-response': { status: 403 } },
    content: [{ type: 'text', text: JSON.stringify({ error: { code: 'FORBIDDEN', message: '无原始索引读取权限' }, traceId: 'fixture-403' }) }] } })
  await f.invoke('readonlyEvidence', { check: 'pathEvidence' })
  await f.invoke('readonlyEvidence', { check: 'policyEvidence' })
  const result = await f.invoke('loopFinalReport', { terminal: 'fixture' })
  assert.equal(result.path_traffic.flowSummary.allowed, 6)
  const detail = result.items.find(fact => fact.check === 'path-event-detail')
  assert.equal(detail.execution_status, 'failed')
  assert.deepEqual(detail.request_attempts.map(attempt => [attempt.http_status, attempt.error_code]), [[403, 'FORBIDDEN']])
  assert.equal(result.items.find(fact => fact.check === 'policyEvidence').status_detail, 'UNAVAILABLE')
  assert.equal(f.calls.filter(call => call.operation === 'get_event_by_id').length, 1)
  assert(!f.calls.some(call => call.operation.includes('search')))

  const notRequested = setup()
  await notRequested.invoke('readonlyEvidence', { check: 'pathEvidence' })
  assert.equal(notRequested.calls.length, 1)
  const noWindow = setup({ input: { source: request.source, target: request.target, port: 8080, protocol: 'tcp' } })
  assert.equal((await noWindow.invoke('readonlyEvidence', { check: 'pathEvidence' })).execution_status, 'not_executed')
  assert.deepEqual(noWindow.calls, [])
})
