import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { create, inputSchema } from '../../compositions/threat-judgement-report/src/index.ts'

const source = 'ai-soc-correlate'
const list = 'get_correlate_incident_judgements'
const report = 'get_correlate_incident_judgement_report'
const config = { readonly: true, connections: { correlate: source } }
const input = { incident_id: 'INC-20260101-000000', judgement_id: '记录-A.01' }
const html = ' \r\n<!DOCTYPE html><html lang="zh-CN"><title>模拟报告</title><p>仅离线样例𠮷</p></html>\r\n'
const runId = 'run-00000000-0000-4000-8000-000000000001'
const row = { incidentId: input.incident_id, judgementId: input.judgement_id }
const resource = (text, mimeType) => ({ contents: [{ uri: 'https://fixture.invalid/resource', mimeType, text }] })
const history = data => resource(JSON.stringify(data), 'application/json')
const page = (rows, metadata = {}) => ({ code: 200, data: { records: rows, total: rows.length, ...metadata } })
const toolText = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }], isError: false })

function fixture({ historyReply = history(page([row])), reportReply = resource(html, 'text/html'), describe, after, onRequest } = {}) {
  const requests = [], discovered = [], controller = new AbortController()
  let fingerprint = 'offline-fingerprint'
  const adapter = Object.assign(async (id, operation, args, signal, expected) => {
    signal.throwIfAborted()
    assert.equal(id, source)
    assert.equal(expected, fingerprint)
    requests.push([operation, args])
    onRequest?.(operation, controller)
    after?.(operation, value => { fingerprint = value })
    const reply = operation === list ? historyReply : reportReply
    if (reply instanceof Error) throw reply
    return reply
  }, {
    fingerprint: id => { assert.equal(id, source); return fingerprint },
    async describe(id, operation, signal) {
      signal.throwIfAborted()
      assert.equal(id, source)
      discovered.push(operation)
      const key = operation === list ? 'incidentId' : 'judgementId'
      const description = { readonly: true, connection: id, operation, fingerprint,
        inputSchema: { type: 'object', additionalProperties: false, properties: { [key]: { type: 'string' } }, required: [key] } }
      return describe?.(description, operation) ?? description
    },
  })
  const workflow = create(adapter)
  const shared = workflow.prepare(input, config, controller.signal)
  const context = { runId, nodeId: 'root/verify', shared, signal: controller.signal, call: fn => fn() }
  const steps = []
  async function run() {
    const verified = await workflow.components.verify(input, config, context)
    steps.push(verified)
    const ready = verified.branch === 'matched'
    if (ready) steps.push(await workflow.components.readReport(verified, config, { ...context, nodeId: 'root/read-report' }))
    return workflow.components.result(steps.at(-1), config, { ...context, nodeId: ready ? 'root/report-result' : 'root/blocked-result' })
  }
  return { workflow, adapter, context, requests, discovered, controller, run, steps, changeConnection: () => { fingerprint = 'changed' } }
}

function noArtifact(f, result) {
  assert.equal(result.complete, false)
  assert.equal(result.summary.artifact_id, undefined)
  assert.deepEqual(f.workflow.artifacts(result, f.context), [])
}

test('只读资源按同一字符串身份依次查询，终态只有校验元数据，产物正文不改写', async () => {
  const f = fixture()
  const result = await f.run()
  assert.deepEqual(f.requests, [[list, { incidentId: input.incident_id }], [report, { judgementId: input.judgement_id }]])
  assert.deepEqual(f.discovered, [list, report])
  assert.deepEqual(f.steps, [{ branch: 'matched' }, { terminal: 'read' }])
  assert.deepEqual(result, { ...input, run_id: runId, status: 'completed', complete: true,
    summary: { artifact_id: 'report', filename: 'threat-judgement-report.html', content_type: 'text/html; charset=utf-8',
      bytes: Buffer.byteLength(html, 'utf8'), sha256: createHash('sha256').update(html, 'utf8').digest('hex') } })
  assert.ok(!JSON.stringify(f.context.shared).includes('模拟报告'))
  // 冻结模块会分别创建节点工厂与产物工厂，但使用同一次 shared。
  const artifact = create(f.adapter).artifacts(result, f.context)
  assert.deepEqual(artifact, [{ id: 'report', filename: 'threat-judgement-report.html', contentType: 'text/html; charset=utf-8', body: html }])
  assert.throws(() => f.workflow.artifacts(result, f.context), /同次运行/u)
})

test('用同一研判记录报告字节数核对 UTF-8 原件，不取邻近记录的长度', async () => {
  const bytes = Buffer.byteLength(html, 'utf8')
  const neighbour = { ...row, judgementId: 'other-fixture', reportBytes: 1 }
  const f = fixture({ historyReply: history(page([neighbour, { ...row, reportBytes: bytes }])) })
  const result = await f.run()
  assert.equal(result.summary.bytes, bytes)
  assert.equal(result.summary.soc_report_bytes, bytes)
  assert.equal(f.requests.length, 2)
  assert.throws(() => f.workflow.artifacts({ ...result, summary: { ...result.summary, soc_report_bytes: 1 } }, f.context), /不一致/u)
  assert.equal(f.workflow.artifacts(result, f.context)[0].body, html)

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

test('输入固定：不接收数字研判号、路径分隔符、空白、替代字段和额外输入', () => {
  const { workflow, controller } = fixture()
  assert.equal(inputSchema.properties.judgement_id.type, 'string')
  for (const judgement_id of [1, '', 'a/b', 'a\\b', '..', 'a%2fb', 'a?b', 'a#b', 'a\n', 'a'.repeat(257), '\uD800']) {
    assert.throws(() => workflow.prepare({ ...input, judgement_id }, config, controller.signal), /原始字符串/u)
  }
  for (const bad of [{ ...input, incident_id: `${input.incident_id}\n` }, { ...input, url: 'https://fixture.invalid' }, { incident_id: input.incident_id, judgementId: input.judgement_id }]) {
    assert.throws(() => workflow.prepare(bad, config, controller.signal), /事件号/u)
  }
  assert.throws(() => workflow.connections({ ...config, readonly: false }), /只读连接/u)
  assert.throws(() => workflow.connections({ readonly: true, connections: { correlate: 'other' } }), /只读连接/u)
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
  assert.equal(f.workflow.artifacts(result, f.context)[0].body, boundary)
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
  await assert.rejects(aborted.run(), /已取消/u)
  assert.equal(aborted.requests.length, 1)
})

test('不能伪造分支或换 Run、事件、报告 ID 和摘要', async () => {
  const f = fixture()
  await assert.rejects(f.workflow.components.readReport({ branch: 'matched' }, config, f.context), /未读报告/u)
  assert.deepEqual(f.requests, [])
  const verified = await f.workflow.components.verify(input, config, f.context)
  const other = fixture()
  await assert.rejects(f.workflow.components.readReport(verified, config, other.context), /未读报告/u)
  await assert.rejects(f.workflow.components.readReport(verified, config, { ...f.context, runId: 'another-run' }), /未读报告/u)
  f.context.shared.scope.requested = { ...input, judgement_id: 'changed-id' }
  await assert.rejects(f.workflow.components.readReport(verified, config, f.context), /未读报告/u)
  f.context.shared.scope.requested = input
  const read = await f.workflow.components.readReport(verified, config, { ...f.context, nodeId: 'root/read-report' })
  await assert.rejects(f.workflow.components.readReport(verified, config, f.context), /未读报告/u)
  assert.throws(() => f.workflow.components.result({ branch: 'blocked' }, config, { ...f.context, nodeId: 'root/blocked-result' }), /缺少同次/u)
  const result = f.workflow.components.result(read, config, { ...f.context, nodeId: 'root/report-result' })
  assert.throws(() => f.workflow.artifacts(result, other.context), /同次运行/u)
  assert.throws(() => f.workflow.artifacts({ ...result, judgement_id: 'changed-id' }, f.context), /同次运行/u)
  assert.throws(() => f.workflow.artifacts({ ...result, summary: { ...result.summary, sha256: 'a'.repeat(64) } }, f.context), /摘要不一致/u)
  assert.equal(f.workflow.artifacts(result, f.context)[0].body, html)
})
