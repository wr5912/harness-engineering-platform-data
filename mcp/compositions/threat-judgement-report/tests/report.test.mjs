import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { fixture, source, list, report, input, html, runId, row, resource, history, page, toolText } from './report-fixture.mjs'

function noArtifact(f, result) {
  assert.equal(result.complete, false)
  assert.equal(result.summary.artifact_id, undefined)
  assert.deepEqual(f.artifacts, [])
}

test('只读资源按同一字符串身份依次查询，终态只有校验元数据，产物正文不改写', async () => {
  const f = fixture()
  const result = await f.run()
  assert.deepEqual(f.requests, [[list, { incidentId: input.incident_id }], [report, { judgementId: input.judgement_id }]])
  assert.deepEqual(f.discovered, [list, report])
  assert.ok(f.progress.some(([node, status]) => node === 'root/report-result' && status === 'completed'))
  assert.deepEqual(result, { ...input, run_id: runId, status: 'completed', complete: true,
    summary: { artifact_id: 'report', filename: 'threat-judgement-report.html', content_type: 'text/html; charset=utf-8',
      bytes: Buffer.byteLength(html, 'utf8'), sha256: createHash('sha256').update(html, 'utf8').digest('hex') } })
  assert.ok(!JSON.stringify(f.context.shared).includes('模拟报告'))
  assert.deepEqual(f.artifacts, [{ id: 'report', filename: 'threat-judgement-report.html', contentType: 'text/html; charset=utf-8', body: html }])
})

test('用同一研判记录报告字节数核对 UTF-8 原件，不取邻近记录的长度', async () => {
  const bytes = Buffer.byteLength(html, 'utf8')
  const neighbour = { ...row, judgementId: 'other-fixture', reportBytes: 1 }
  const f = fixture({ historyReply: history(page([neighbour, { ...row, reportBytes: bytes }])) })
  const result = await f.run()
  assert.equal(result.summary.bytes, bytes)
  assert.equal(result.summary.soc_report_bytes, bytes)
  assert.equal(f.requests.length, 2)
  assert.equal(f.artifacts[0].body, html)

  const shortened = fixture({ historyReply: history(page([{ ...row, reportBytes: bytes }])), reportReply: resource(html.trim(), 'text/html') })
  const blocked = await shortened.run()
  assert.equal(blocked.status, 'blocked')
  assert.equal(blocked.summary.operation, report)
  assert.equal(blocked.summary.code, 'report_size_mismatch')
  assert.equal(shortened.requests.length, 2)
  noArtifact(shortened, blocked)
})

test('拒绝错误和越界长度，不访问报告；空长度历史记录不供作字节数证据', async () => {
  for (const [reportBytes, code] of [[0, 'no_saved_report'], [1_048_577, 'report_too_large'],
    [-1, 'invalid_report_size'], [1.5, 'invalid_report_size'], ['90', 'invalid_report_size']]) {
    const f = fixture({ historyReply: history(page([{ ...row, reportBytes }])) })
    const result = await f.run()
    assert.equal(result.summary.code, code)
    assert.deepEqual(f.requests, [[list, { incidentId: input.incident_id }]])
    noArtifact(f, result)
  }
  const unspecified = fixture({ historyReply: history(page([{ ...row, reportBytes: null }])) })
  const result = await unspecified.run()
  assert.equal(result.status, 'completed')
  assert.equal(result.summary.soc_report_bytes, undefined)
})

test('输入固定：不接收数字研判号、路径分隔符、空白、替代字段和额外输入', async () => {
  const f = fixture()
  for (const judgement_id of [1, '', 'a/b', 'a\\b', '..', 'a%2fb', 'a?b', 'a#b', 'a\n', 'a'.repeat(257), '\uD800']) {
    await assert.rejects(f.run({ ...input, judgement_id }))
  }
  for (const bad of [{ ...input, incident_id: `${input.incident_id}\n` }, { ...input, url: 'https://fixture.invalid' }, { incident_id: input.incident_id, judgementId: input.judgement_id }]) {
    await assert.rejects(f.run(bad))
  }
  await assert.rejects(f.run(input, { config: { readonly: false, connections: { correlate: source } } }), /只读连接/u)
  assert.deepEqual(f.requests, [])
})

test('只接受明示 JSON 数组与既有 SOC 业务包装；兼容 SDK 的 JSON 工具文本回执', async () => {
  for (const historyReply of [history([row]), history({ code: '0', data: [row] }), toolText(page([row])),
    history({ code: 200, data: { list: [row] } }), history({ code: 200, rows: [row], total: 1 })]) {
    const f = fixture({ historyReply })
    assert.equal((await f.run()).status, 'completed')
    assert.equal(f.requests.length, 2)
  }
})

test('未匹配、跨事件、重复身份、未证明类型或未知结构都不读报告', async t => {
  for (const [name, reply, status, code] of [
    ['空列表', history(page([])), 'not_found', 'not_visible_in_list'],
    ['其他研判', history([ { ...row, judgementId: 'other-fixture' } ]), 'not_found', 'not_visible_in_list'],
    ['不同事件', history([ { ...row, incidentId: 'INC-20260101-000001' } ]), 'blocked', 'incident_mismatch'],
    ['外围事件不一致', history({ ...page([row]), incidentId: 'INC-20260101-000001' }), 'blocked', 'incident_mismatch'],
    ['重复', history([row, row]), 'blocked', 'ambiguous_record'],
    ['数字研判号', history([ { ...row, judgementId: 42 } ]), 'failed', 'invalid_record_id'],
    ['不把通用 id 当研判号', history([ { id: input.judgement_id } ]), 'failed', 'invalid_record_id'],
    ['未证明业务成功', history({ data: [row] }), 'failed', 'unexpected_list'],
    ['多个数组', history({ code: 200, data: { records: [row], rows: [row] } }), 'failed', 'unexpected_list'],
    ['外层和数据同时带列表', history({ code: 200, data: [row], rows: [] }), 'failed', 'unexpected_list'],
    ['未知结构', history({ code: 200, data: { items: [row] } }), 'failed', 'unexpected_list'],
    ['坏 JSON', resource('fixture:body', 'application/json'), 'failed', 'invalid_json'],
    ['不是资源 JSON', resource(JSON.stringify([row]), 'text/html'), 'failed', 'unexpected_receipt'],
    ['上游业务失败', history({ code: 403, data: [row], message: '仅用于离线的内部消息' }), 'failed', 'soc_rejected'],
  ]) {
    await t.test(name, async () => {
      const f = fixture({ historyReply: reply })
      const result = await f.run()
      assert.equal(result.status, status)
      assert.equal(result.summary.code, code)
      assert.equal(result.summary.operation, list)
      assert.equal(result.summary.connection, source)
      if (code === 'soc_rejected') assert.equal(result.summary.business_code, '403')
      assert.ok(!JSON.stringify(result).includes('仅用于离线的内部消息'))
      assert.deepEqual(f.requests, [[list, { incidentId: input.incident_id }]])
      assert.deepEqual(f.discovered, [list])
      noArtifact(f, result)
    })
  }
})

test('目录不声明分页：响应指明未读全或总数矛盾时拒绝，不猜下一页', async () => {
  for (const metadata of [{ total: 2 }, { _truncated: true }, { truncated: true }, { hasMore: true }, { hasNext: true }, { nextCursor: 'offline-cursor' }]) {
    const f = fixture({ historyReply: history(page([row], metadata)) })
    const result = await f.run()
    assert.equal(result.summary.code, 'list_incomplete')
    assert.deepEqual(f.requests, [[list, { incidentId: input.incident_id }]])
    noArtifact(f, result)
  }
})

test('报告必须是唯一 HTML 资源，正文有 UTF-8 字节上限且不截断', async () => {
  for (const [reply, code] of [
    [toolText(html), 'unexpected_receipt'],
    [resource(html, 'application/json'), 'unexpected_receipt'],
    [{ ...resource(html, 'text/html'), _truncated: true }, 'receipt_truncated'],
    [resource('{"message":"无报告"}', 'text/html'), 'unexpected_html'],
    [resource('', 'text/html'), 'unexpected_html'],
    [{ contents: [resource(html, 'text/html').contents[0], resource(html, 'text/html').contents[0]] }, 'unexpected_receipt'],
    [resource(`<html>${'研'.repeat(349_526)}</html>`, 'text/html'), 'report_too_large'],
  ]) {
    const f = fixture({ reportReply: reply })
    const result = await f.run()
    assert.equal(result.status, 'failed')
    assert.equal(result.summary.code, code)
    assert.equal(result.summary.operation, report)
    assert.equal(f.requests.length, 2)
    noArtifact(f, result)
  }
  const prefix = '<html>', suffix = '</html>'
  const boundary = prefix + 'N'.repeat(1_048_576 - prefix.length - suffix.length) + suffix
  const f = fixture({ reportReply: resource(boundary, 'text/html') })
  const result = await f.run()
  assert.equal(result.summary.bytes, 1_048_576)
  assert.equal(f.artifacts[0].body, boundary)
})

test('调度和目录失败保留阶段、连接、操作和可用状态，但不泄露原错误', async () => {
  const f = fixture({ reportReply: Object.assign(new Error('fixture:private-message'), { stage: 'invocation', status: 403 }) })
  const result = await f.run()
  assert.equal(result.summary.dispatch_status, 403)
  assert.equal(result.summary.stage, 'invocation')
  assert.equal(result.summary.operation, report)
  assert.ok(!JSON.stringify(result).includes('private-message'))
  noArtifact(f, result)
  for (const describe of [value => ({ ...value, readonly: false }), value => ({ ...value, fingerprint: 'unrelated' }), value => ({ ...value,
    inputSchema: { ...value.inputSchema, properties: { ...value.inputSchema.properties, pageNum: { type: 'number' } } } })]) {
    const bad = fixture({ describe })
    const blocked = await bad.run()
    assert.equal(blocked.summary.stage, 'discovery')
    assert.equal(blocked.summary.code, 'readonly_unverified')
    assert.equal(bad.requests.length, 0)
  }
  const drift = fixture({ after(operation, set) { if (operation === list) set('changed') } })
  const blocked = await drift.run()
  assert.equal(blocked.summary.code, 'connection_changed')
  assert.equal(drift.requests.length, 1)
  noArtifact(drift, blocked)
  const aborted = fixture({ onRequest(operation, controller) { if (operation === list) controller.abort() } })
  await assert.rejects(aborted.run(), { name: 'AbortError' })
  assert.equal(aborted.requests.length, 1)
})

test('流程实际输入与冻结事件或研判 ID 不一致时拒绝读取', async () => {
  for (const requested of [{ ...input, judgement_id: 'changed-id' }, { ...input, incident_id: 'INC-20260101-000001' }]) {
    const f = fixture()
    await assert.rejects(f.run(input, { requested }), /LFX/u)
    assert.equal(f.failures[0][0], 'root/verify')
    assert.match(f.failures[0][1], /冻结范围/u)
    assert.deepEqual(f.requests, [])
    assert.deepEqual(f.artifacts, [])
  }
})
