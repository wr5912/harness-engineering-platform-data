import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { renderArtifacts as inspection } from './inspection.ts'
import { renderArtifacts as fault } from './fault.ts'
import { faultTemplate, inspectionTemplate } from './templates.generated.ts'

const html = 'text/html; charset=utf-8', json = 'application/json', markdown = 'text/markdown; charset=utf-8'
const artifact = (id, filename, contentType, body) => ({ id, filename, contentType, body })
const runId = 'run-00000000-0000-4000-8000-000000000001'
const benignString = '示例设备 </script><不可信标签> &\u2028测试'
const dataIsland = (body, id) => JSON.parse(body.match(new RegExp(`<script id="${id}" type="application/json">([\\s\\S]*?)</script>`))[1])
const js = body => [...body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].filter(match => !match[1].includes('application/json')).map(match => match[2])
const css = body => body.match(/<style>([\s\S]*?)<\/style>/)[1]
function assertEnvelope(body, template, scriptPolicy) {
  assert.ok(body.includes(template.source))
  assert.ok(body.includes(template.sha256))
  assert.equal(createHash('sha256').update(template.html).digest('hex'), template.sha256)
  assert.equal(css(body), css(template.html))
  assert.deepEqual(js(body), js(template.html))
  for (const script of js(body)) {
    const hash = `sha256-${createHash('sha256').update(script).digest('base64')}`
    assert.equal(body.includes(hash), scriptPolicy)
  }
  assert.equal(body.includes('Content-Security-Policy'), scriptPolicy)
  assert.doesNotMatch(body, /<不可信标签>|__SECURITY_INSPECTION_DATA__|__FAULT_PRESENTATION_DATA__/u)
}

for (const kind of ['routine', 'deep']) {
  test(`${kind} 原 HTML 使用固定模板和同 Run details；保留 Markdown 等原产物`, () => {
    const result = { run_id: runId, kind, checks: { status: { items: [{ hostname: benignString }] } } }
    const original = [
      artifact('report', 'inspection-report.html', html, '<html>旧版</html>'),
      artifact('details', 'inspection-details.json', json, JSON.stringify(result)),
      artifact('chat', 'inspection-chat.md', markdown, '旧 markdown'),
      artifact('markdown', 'inspection-report.md', markdown, '完整 markdown'),
    ]
    Object.freeze(original[0]); Object.freeze(original)
    const [report, ...retained] = inspection(result, original)
    assert.deepEqual(retained, original.slice(1))
    assert.equal(report.filename, original[0].filename)
    assert.equal(report.contentType, original[0].contentType)
    assert.deepEqual(dataIsland(report.body, 'inspection-data'), { data: result, mode: 'report' })
    assertEnvelope(report.body, inspectionTemplate, true)
    assert.match(report.body, /function openPrint\(\)[\s\S]+?clone\.dataset\.dshFileAction = 'print'/)
    assert.match(report.body, /checkbox\.addEventListener\('change'[\s\S]+?appendix\.hidden = !checkbox\.checked/)
    assert.throws(() => inspection({ ...result, run_id: 'wrong' }, original), /与本 Run 或流程类型不一致/)
    assert.throws(() => inspection(result, [...original, original[0]]), /唯一/)
    assert.throws(() => inspection({ ...result, kind: 'status' }, original), /缺少本 Run 的巡检结果/)
  })
}

async function fixedWorkflow(composition, digest) {
  const path = new URL(`../../compositions/${composition}/versions/${digest}/bundle.json`, import.meta.url)
  const bundle = JSON.parse(readFileSync(path, 'utf8'))
  assert.equal(createHash('sha256').update(JSON.stringify(bundle)).digest('hex'), digest)
  const { create } = await import(`data:text/javascript;base64,${Buffer.from(bundle.typescript).toString('base64')}`)
  return create(async () => assert.fail('仅计算报告，不应请求上游'))
}

for (const [composition, digest, kind] of [
  ['inspection-routine', 'bb89a7a0fa77121394c2f4d1f67220642fc79f072bc3e86480e671138ba87a5b', 'routine'],
  ['inspection-deep', 'e97a43ca44ef8d547838c9b4305ae89bc0c6a81dc96a8780ee01287f18ee33f9', 'deep'],
]) {
  test(`${composition} 原冻包 details 同时供固定业务聊天和原报告使用`, async () => {
    const workflow = await fixedWorkflow(composition, digest)
    const result = { run_id: runId, kind, status: 'incomplete', execution_status: 'completed', scope: { count: 1 }, checks: {
      status: { status: 'incomplete', items: [{ assetId: 1, ip: '192.0.2.1', status: 'unknown' }] },
    } }
    const original = await workflow.artifacts(result)
    const current = inspection(result, original)
    assert.deepEqual(current.slice(1), original.slice(1))
    const details = JSON.parse(original.find(item => item.id === 'details').body)
    const report = current.find(item => item.id === 'report')
    assert.deepEqual(dataIsland(report.body, 'inspection-data'), { data: details, mode: 'report' })
    assertEnvelope(report.body, inspectionTemplate, true)
  })
}

function faultInputs(kind, raw = '原始回执') {
  const result = { run_id: runId, kind, raw_receipts: [{ id: 'receipt-1', privateKey: '不会进入 HTML' }], items: [] }
  const scope = kind === 'business-access' ? { source: { ip: '192.0.2.10' }, target: { ip: '192.0.2.11' } } : { asset: { assetId: 12, ip: '192.0.2.20' } }
  const projected = { run_id: runId, kind, scope, items: [{ id: 'fact-a', run_id: runId, remarks: benignString }] }
  const doc = (report, receipts) => `<html><script id="fault-presentation-data" type="application/json">${JSON.stringify({ report, receipts }).replace(/</g, '\\u003c')}</script></html>`
  const full = { id: 'receipt-1', content: raw, truncated: false }
  const compact = { id: 'receipt-1', text: '原始', truncated: true }
  const artifacts = [
    artifact('report', `${kind}-report.html`, html, doc(projected, [full])),
    artifact('details', `${kind}-details.json`, json, JSON.stringify(result)),
    artifact('chat', `${kind}-report-chat.html`, html, doc(projected, [compact])),
  ]
  return { result, artifacts, full, compact, projected, doc }
}

for (const kind of ['business-access', 'device-offline']) {
  test(`${kind} 保留原冻结的安全事实和同 Run 明细，仅换固定模板`, () => {
    const { result, artifacts, full, compact, projected } = faultInputs(kind)
    const [report, details, chat] = fault(result, artifacts)
    assert.deepEqual(details, artifacts[1])
    assert.deepEqual(dataIsland(report.body, 'fault-presentation-data'), { report: projected, receipts: [full] })
    assert.deepEqual(dataIsland(chat.body, 'fault-presentation-data'), { report: projected, receipts: [compact] })
    assert.equal(report.filename, artifacts[0].filename)
    assert.equal(chat.filename, artifacts[2].filename)
    assertEnvelope(report.body, faultTemplate, true)
    assertEnvelope(chat.body, faultTemplate, false)
    assert.ok([report, chat].every(item => !item.body.includes(result.raw_receipts[0].privateKey)))
    assert.match(report.body, /data-dsh-file-action=print/)
  })
}

test('拒绝排故异 Run、异类型、异事实及错配回执，不恢复任何旧报告', () => {
  const { result, artifacts, projected, compact, doc } = faultInputs('business-access')
  const [report, details, chat] = artifacts
  assert.throws(() => fault(result, [report, details, { ...chat, body: doc({ ...projected, run_id: 'wrong' }, [compact]) }]), /与本 Run/)
  assert.throws(() => fault(result, [report, details, { ...chat, body: doc({ ...projected, kind: 'device-offline' }, [compact]) }]), /与本 Run/)
  assert.throws(() => fault(result, [report, details, { ...chat, body: doc({ ...projected, scope: {} }, [compact]) }]), /聊天投影不一致/)
  assert.throws(() => fault(result, [report, details, { ...chat, body: doc(projected, [{ ...compact, id: 'other' }]) }]), /聊天投影不一致/)
  assert.throws(() => fault(result, [report, details, { ...chat, body: '<html>旧版</html>' }]), /唯一的数据入口/)
})

for (const [composition, digest, kind] of [
  ['troubleshooting-business-access', process.env.HEP_TEST_BUSINESS_FAULT_FLOW ?? '6bd2eb928ea182a5a06074efccd351071a96fb93b5048589bf459b8437b756e9', 'business-access'],
  ['troubleshooting-device-offline', process.env.HEP_TEST_OFFLINE_FAULT_FLOW ?? 'd03310070ef592099a389754411342619603752783a3580281ea0a3f5d7c0d80', 'device-offline'],
]) {
  test(`${composition} 直接复用已提交冻结包输出的安全投影，不请求上游`, async () => {
    const workflow = await fixedWorkflow(composition, digest)
    const result = {
      kind, run_id: runId, status: 'incomplete', scope: {},
      items: [
        { id: 'f-1', run_id: runId, check: 'soc-state', status: 'unknown', message: '只读观察待核实', raw_receipt_refs: [{ run_id: runId, receipt_id: 'r-1' }] },
        { id: 'foreign-fact', run_id: 'different-run' },
      ],
      raw_receipts: [{ id: 'r-1', raw: { status: 'sample', password: '不得进入展示' } }],
    }
    const original = await workflow.artifacts(result)
    const projected = fault(result, original)
    const oldReport = original.find(item => item.id === 'report')
    const newReport = projected.find(item => item.id === 'report')
    const oldBody = dataIsland(oldReport.body, 'fault-presentation-data')
    const newBody = dataIsland(newReport.body, 'fault-presentation-data')
    assert.deepEqual(newBody, oldBody)
    assert.deepEqual(newBody.report.items.map(item => item.id), ['f-1'])
    assert.ok(!newReport.body.includes('不得进入展示'))
    assertEnvelope(newReport.body, faultTemplate, true)
  })
}

test('模板增加导致聊天超限时只节选安全回执；完整报告保留原回执', () => {
  const raw = '业务样例'.repeat(15_000)
  const { result, artifacts, projected, full, doc } = faultInputs('device-offline', raw)
  const [report, details, chat] = artifacts
  const [newReport, _, newChat] = fault(result, [report, details, { ...chat, body: doc(projected, [full]) }])
  assert.equal(dataIsland(newReport.body, 'fault-presentation-data').receipts[0].content, raw)
  const compact = dataIsland(newChat.body, 'fault-presentation-data')
  assert.deepEqual(compact.report, projected)
  assert.equal(compact.receipts[0].truncated, true)
  assert.ok(Buffer.byteLength(newChat.body) <= 256 * 1024)
  const largeFact = { ...projected, message: '界'.repeat(90_000) }
  assert.throws(() => fault(result, [
    { ...report, body: doc(largeFact, [full]) }, details, { ...chat, body: doc(largeFact, [full]) },
  ]), /未以截断业务结论交付/)
})
