import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { pendingIncidentIds } from '../src/index.ts'
import { componentBatch, completed, config, conflict, fixture, id, OPERATION, page, report, reportBody, ROOT_RUN, row, run } from './fixtures.mjs'

const flow = JSON.parse(readFileSync(new URL('../flow.json', import.meta.url), 'utf8'))

test('原生图含独立终态、真实回边、相符的组件和端口；不内嵌假版本', () => {
  const { nodes, edges } = flow.data
  const { components } = fixture().workflow
  assert.equal(flow.metadata.hep.typescript, 'src/index.ts')
  assert.deepEqual(nodes.filter(node => node.data.node.is_output).map(node => node.id), ['empty', 'list-failed', 'finished'])
  assert.equal(new Set(nodes.map(node => node.id)).size, nodes.length)
  assert.ok(!nodes.some(node => node.data.type === 'HepChild'))
  for (const node of nodes) {
    assert.equal(node.id, node.data.id)
    assert.ok(Number.isFinite(node.position.x) && Number.isFinite(node.position.y))
    const source = node.data.node.template.code.value
    for (const callback of source.matchAll(/await component\('([^']+)'/g)) assert.equal(typeof components[callback[1]], 'function')
  }
  for (const edge of edges) {
    const source = nodes.find(node => node.id === edge.source).data.node
    const target = nodes.find(node => node.id === edge.target).data.node
    assert.equal(edge.data.sourceHandle.id, edge.source)
    assert.equal(edge.data.targetHandle.id, edge.target)
    assert.ok(source.outputs.some(output => output.name === edge.data.sourceHandle.name && output.display_name))
    assert.equal(target.template[edge.data.targetHandle.fieldName].show, true)
  }
  const back = edges.find(edge => edge.source === 'result-gate' && edge.target === 'select')
  assert.equal(back.data.sourceHandle.name, 'next')
  assert.equal(back.data.targetHandle.fieldName, 'retry')
})

test('入参及固定依赖只接受登记合同，不接收调度、事件或版本文本', () => {
  const { workflow, context } = fixture()
  assert.deepEqual(workflow.inputSchema.properties.batch_size, { type: 'integer', const: 1 })
  assert.deepEqual(workflow.connections(config), ['fixture-correlate'])
  for (const input of [{}, { batch_size: 0 }, { batch_size: 2 }, { batch_size: '1' }, { batch_size: 1, source: 'schedule' }, { batch_size: 1, incident_id: id(1) }]) {
    assert.throws(() => workflow.prepare(input, config, context.signal), /batch_size/)
  }
  for (const fixedDependencies of [[], [...config.options.fixedDependencies, ...config.options.fixedDependencies], [{ compositionId: 'unrelated', versionId: 'a'.repeat(64) }], [{ compositionId: 'threat-analysis', versionId: 'unfixed' }]]) {
    assert.throws(() => workflow.prepare({ batch_size: 1 }, { ...config, options: { fixedDependencies } }, context.signal), /固定版本/)
  }
})

test('兼容原桥的行形状，校验事件 ID 并按首次出现顺序去重', () => {
  const rows = [row(2), null, { incidentId: 'bad' }, { incident_id: id(1) }, { id: id(2) }, { incidentId: id(3), incident_id: id(4) }, { id: id(5), extra: '忽略' }]
  const expected = [id(2), id(1), id(5)]
  for (const body of [rows, { records: rows }, { code: 200, data: { rows } }, { code: '200', data: { records: rows } }, { data: { items: rows } }, { data: { list: rows } }]) {
    assert.deepEqual(pendingIncidentIds(body), expected)
    assert.deepEqual(pendingIncidentIds({ structuredContent: body }), expected)
    assert.deepEqual(pendingIncidentIds({ content: [{ type: 'text', text: JSON.stringify(body) }] }), expected)
    assert.deepEqual(pendingIncidentIds({ ok: true, status: 200, json: body }), expected)
  }
})

test('区分真实空表、结构异常、业务回执失败和 MCP 失败，零子调用', async () => {
  for (const [reply, status, reason, failureCode] of [
    [page([]), 'completed', 'empty'],
    [{ data: { total: 0 } }, 'failed', 'pending_response_invalid', 'PENDING_RESPONSE_INVALID'],
    [{ data: { total: 1, rows: [] } }, 'failed', 'pending_response_invalid', 'PENDING_RESPONSE_INVALID'],
    [{ data: { total: '0', rows: [] } }, 'completed', 'empty'],
    [{ data: { total: null, rows: [] } }, 'failed', 'pending_response_invalid', 'PENDING_RESPONSE_INVALID'],
    [{ data: { rows: [], records: [row(1)] } }, 'failed', 'pending_response_invalid', 'PENDING_RESPONSE_INVALID'],
    [page([{ incidentId: 'not-valid' }]), 'failed', 'pending_response_invalid', 'PENDING_RESPONSE_INVALID'],
    [page(Array.from({ length: 101 }, (_, i) => row(i + 1))), 'failed', 'pending_response_invalid', 'PENDING_RESPONSE_INVALID'],
    [{ code: 200, data: { _truncated: true, rows: [] } }, 'failed', 'pending_response_invalid', 'PENDING_RESPONSE_INVALID'],
    [{ content: [{ type: 'text', text: '[无效正文' }] }, 'failed', 'pending_response_invalid', 'PENDING_RESPONSE_INVALID'],
    [page([], 500), 'failed', 'pending_fetch_failed', 'PENDING_BUSINESS_FAILED'],
    [{ isError: true, structuredContent: { code: 403, data: [] } }, 'failed', 'pending_fetch_failed', 'PENDING_REQUEST_FAILED'],
    [{ ok: false, status: 503, json: { code: 503, data: [] } }, 'failed', 'pending_fetch_failed', 'PENDING_REQUEST_FAILED'],
  ]) {
    const f = fixture({ reply }), result = await componentBatch(f)
    assert.deepEqual(f.events, ['describe', ...Array(reply.data?._truncated ? 4 : 1).fill('get')])
    assert.deepEqual(f.calls, [])
    assert.equal(result.status, status)
    assert.equal(result.stopped_reason, reason)
    assert.equal(result.pending_error?.code, failureCode)
    if (failureCode) {
      assert.equal(result.pending_error.operation_id, OPERATION)
      assert.equal(result.pending_error.connection_id, 'fixture-correlate')
      assert.equal(result.failed, 1)
      if (reply.status) assert.equal(result.pending_error.http_status, reply.status)
    }
  }
})

test('非 GET、发现失败或目标指纹冲突不会发送查询；调度状态不扩散原回执', async () => {
  for (const discovery of [{ readonly: false }, { readonly: true, fingerprint: 'new-target' },
    Object.assign(new Error('本地夹具失败'), { stage: 'discovery', status: 403, receipt: { error: { code: 'fixture_collision' } } })]) {
    const f = fixture({ discovery }), result = await componentBatch(f)
    assert.deepEqual(f.events, ['describe'])
    assert.deepEqual(f.calls, [])
    assert.equal(result.pending_error.code, 'PENDING_DISCOVERY_FAILED')
    assert.equal(result.pending_error.stage, 'discovery')
    if (discovery instanceof Error) {
      assert.equal(result.pending_error.mcp_status, 403)
      assert.equal(result.pending_error.upstream_code, 'fixture_collision')
      assert.equal(result.pending_error.receipt, undefined)
    }
  }
})

test('冲突跳过且不计额度，下一次成功即停，只投影原报告描述和公开摘要', async () => {
  const f = fixture({ reply: page([row(1), row(1), row(2), row(3)]), outcomes: { [id(1)]: { ...conflict, error_code: 'already_claimed' } } })
  const result = await componentBatch(f)
  assert.deepEqual(f.events, ['describe', 'get'])
  assert.deepEqual(f.reads.map(({ pageNum, pageSize }) => [pageNum, pageSize]), [[1, 10]])
  assert.deepEqual(f.calls, [id(1), id(2)])
  assert.equal(result.run_id, ROOT_RUN)
  assert.deepEqual([result.found, result.attempted, result.completed, result.skipped_claim_rejected, result.failed], [3, 1, 1, 1, 0])
  assert.equal(result.stopped_reason, 'max_events')
  assert.deepEqual(result.results, [
    { incident_id: id(1), run_id: run(1), status: 'skipped_claim_rejected', claim_status: 'rejected', error_code: 'already_claimed' },
    { incident_id: id(2), run_id: run(2), status: 'completed', claim_status: 'claimed', report: report(run(2)), delivery: { status: 'completed', markdown: '良性报告摘要' } },
  ])
  assert.ok(!JSON.stringify(result).includes('不应透出'))
  assert.ok(!JSON.stringify(result).includes(reportBody))
})

test('响应超限逐级缩页，冲突耗尽后才读下一页，回执不明立即停止', async () => {
  const oversized = Object.assign(new Error('上游响应过大'), { status: 502 })
  const f = fixture({
    reply: ({ pageNum, pageSize }) => pageSize > 2 ? oversized : page([row(pageNum), row(pageNum + 1)]),
    outcomes: { [id(1)]: conflict, [id(2)]: conflict, [id(3)]: new Error('未收到子运行回执') },
  })
  const result = await componentBatch(f)
  assert.deepEqual(f.reads.map(({ pageNum, pageSize }) => [pageNum, pageSize]), [[1, 10], [1, 5], [1, 2], [2, 2]])
  assert.deepEqual(f.calls, [id(1), id(2), id(3)])
  assert.equal(result.results.at(-1).status, 'unknown')
  const tooBig = fixture({ reply: () => oversized })
  assert.equal((await componentBatch(tooBig)).pending_error.code, 'PENDING_RESPONSE_TOO_LARGE')
  assert.deepEqual(tooBig.reads.map(({ pageSize }) => pageSize), [10, 5, 2, 1])
  assert.deepEqual(tooBig.calls, [])
  const unavailable = fixture({ reply: Object.assign(new Error('gateway unavailable'), { status: 502 }) })
  assert.equal((await componentBatch(unavailable)).pending_error.code, 'PENDING_REQUEST_FAILED')
  assert.equal(unavailable.reads.length, 1)
})

test('原运行保留完整研判摘要并独立投影业务校验、SOC 回写和归档状态', async () => {
  const markdown = '例行盘点记录。\n'.repeat(9_000)
  const f = fixture({ defaultOutcome: { ...completed, validation: { status: 'failed', raw: '不应透出' },
    delivery: { status: 'completed', markdown, storage: { summary: { status: 'unknown', error: '不应透出' }, report: { status: 'saved', path: '不应透出' } } },
    report_status: 'not_saved',
  } })
  const { results: [item] } = await componentBatch(f)
  assert.equal(item.status, 'completed')
  assert.deepEqual(item.validation, { status: 'failed' })
  assert.deepEqual(item.delivery, { status: 'completed', markdown, storage: { summary: { status: 'unknown' }, report: { status: 'saved' } } })
  assert.equal(item.report_status, 'not_saved')
  assert.ok(!JSON.stringify(item).includes('不应透出'))
})

test('父 Run 归档唯一案内原件；摘要错误或原件缺失不返回报告引用', async () => {
  const matched = fixture({ outcomes: { [id(1)]: conflict } })
  const result = await componentBatch(matched)
  const { id: reportId, filename, contentType } = report(run(2))
  assert.deepEqual(matched.workflow.artifacts(result, matched.context), [{ id: reportId, filename, contentType, body: reportBody }])
  assert.deepEqual(matched.workflow.artifacts(result, { ...matched.context, runId: run(99) }), [])
  const snapshot = JSON.parse(JSON.stringify(matched.context.shared))
  assert.deepEqual(snapshot.threat_artifacts, {})
  assert.ok(!JSON.stringify(snapshot).includes(reportBody))
  const wrongBytes = { ...result, results: [result.results[0], { ...result.results[1], report: { ...report(run(2)), bytes: reportBody.length } }] }
  assert.deepEqual(matched.workflow.artifacts(wrongBytes, matched.context), [])

  for (const reportMode of ['missing', 'bad-digest']) {
    const f = fixture({ reportMode }), response = await componentBatch(f)
    assert.equal(response.results[0].report, undefined)
    assert.equal(response.results[0].report_status, 'not_saved')
    assert.equal(response.results[0].status, 'completed')
    assert.deepEqual(f.workflow.artifacts(response, f.context), [])
  }
})

test('所有明确冲突可耗尽页，正常完成末项同样标为 drained', async () => {
  const all = fixture({ defaultOutcome: conflict })
  const exhausted = await componentBatch(all)
  assert.deepEqual(all.calls, [id(1), id(2), id(3)])
  assert.deepEqual([exhausted.found, exhausted.attempted, exhausted.completed, exhausted.skipped_claim_rejected, exhausted.failed, exhausted.stopped_reason], [3, 0, 0, 3, 0, 'drained'])
  const last = fixture({ reply: page([row(1)]), defaultOutcome: completed })
  assert.equal((await componentBatch(last)).stopped_reason, 'drained')
})

test('未知、非显式冲突和任何其他状态只计一次，不重试也不换候选', async () => {
  for (const [outcome, expected] of [
    [new Error('良性模拟无回执'), 'unknown'], [{ status: 'unknown' }, 'unknown'],
    [{ ...conflict, claim_status: 'unknown' }, 'unknown'], [{ ...conflict, skip_pending_candidate: false }, 'claim_failed'],
    [{ status: 'claim_failed', error_code: 409 }, 'claim_failed'], [{ status: 'skipped_claim_rejected' }, 'unknown'],
    [{ status: 'preflight_failed' }, 'preflight_failed'], [{ status: 'writeback_failed' }, 'writeback_failed'],
  ]) {
    const f = fixture({ defaultOutcome: outcome }), result = await componentBatch(f)
    assert.deepEqual(f.calls, [id(1)])
    assert.equal(result.attempted, 1)
    assert.equal(result.completed, 0)
    assert.equal(result.failed, 1)
    assert.equal(result.stopped_reason, 'max_events')
    assert.equal(result.results[0].status, expected)
  }
})

test('错误目标、错误父 Run、结果多项和案内 Run 复用阻止冲突续领', async () => {
  const conflicting = { ...conflict, incident_id: id(1), run_id: run(1) }
  for (const reply of [
    { run_id: ROOT_RUN, status: 'failed', results: [{ ...conflicting, incident_id: id(2) }] },
    { run_id: run(999), status: 'failed', results: [conflicting] },
    { run_id: ROOT_RUN, status: 'failed', results: [conflicting, conflicting] },
    { run_id: ROOT_RUN, status: 'failed', results: [{ ...conflicting, run_id: ROOT_RUN }] },
    { run_id: ROOT_RUN, results: [conflicting] },
  ]) {
    const f = fixture({ defaultOutcome: () => reply }), result = await componentBatch(f)
    assert.deepEqual(f.calls, [id(1)])
    assert.equal(result.results[0].status, 'unknown')
    assert.equal(result.results[0].error_code, 'CHILD_RESULT_INVALID')
  }
  const f = fixture({ defaultOutcome: { ...conflict, run_id: run(1) } }), result = await componentBatch(f)
  assert.deepEqual(f.calls, [id(1), id(2)])
  assert.equal(result.results[1].error_code, 'CHILD_RUN_ID_REUSED')
})

test('调用中取消会退出且不请求下一条；拒绝收到篡改的候选 ID', async () => {
  const abort = new AbortController()
  const f = fixture({ signal: abort.signal, defaultOutcome: () => { abort.abort(); return {} } })
  await assert.rejects(componentBatch(f), { name: 'AbortError' })
  assert.deepEqual(f.calls, [id(1)])
  const g = fixture(), { components } = g.workflow
  const ready = await components.listPending(g.input, config, g.context)
  components.selectCandidate(ready, config, g.context)
  await assert.rejects(components.runCandidate({ incident_id: id(3) }, config, g.context), /选择不符/)
  assert.deepEqual(g.calls, [])
})
