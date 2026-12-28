import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readCompositions } from '@harness-engineering-platform/hep-mcp/composition-catalog'
import { lfxDigest } from '@harness-engineering-platform/hep-mcp/lfx-bundle-digest'
import { renderArtifacts as inspection } from './inspection.ts'
import { renderArtifacts as fault } from './fault.ts'
import { renderArtifacts as faultWithTemplateProvenance } from './fault-with-template-provenance.ts'
import faultTemplate from './fault-template.generated.json' with { type: 'json' }
import inspectionTemplate from './inspection-template.generated.json' with { type: 'json' }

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

const dataRoot = process.env.HARNESS_ASSET_ROOT
const program = process.env.HARNESS_PROGRAM_ROOT
const { resolveComposition } = await import(pathToFileURL(join(program, 'tests/support/composition-runtime.mjs')).href)
const { createCompositionProviderRegistry } = await import(pathToFileURL(join(program, 'packages/host/hep-mcp/src/composition-providers.ts')).href)

function publishedProviders(catalog, lfxAdapter) {
  const registry = createCompositionProviderRegistry('security-report-fixture')
  const providers = new Map()
  for (const { published } of catalog.compositions) {
    if (published?.engine !== 'lfx' || !published.provider) continue
    const key = JSON.stringify(published.provider)
    const registration = providers.get(key) ?? { ...published.provider, contractVersion: 1,
      ownerId: 'security-report-fixture', lfxWorkflows: [], runtime: { lfxAdapter } }
    registration.lfxWorkflows.push(published.workflow)
    providers.set(key, registration)
  }
  for (const provider of providers.values()) registry.register(provider)
  return registry.snapshot
}

async function frozenArtifacts(composition, result) {
  const { catalog } = readCompositions(join(dataRoot, 'mcp/compositions.json'))
  const config = catalog.compositions.find(entry => entry.id === composition)?.published
  assert.ok(config?.flowDigest, `${composition} 缺少发布摘要`)
  const lfxAdapter = async () => assert.fail('仅计算报告，不应请求上游')
  const providerSnapshot = publishedProviders(catalog, lfxAdapter)
  const { bundle, workflow } = await resolveComposition(dataRoot, config, catalog, { lfxAdapter, providerSnapshot }, { published: true })
  assert.equal(bundle.schemaVersion, 2)
  assert.equal(bundle.typescript, undefined)
  assert.equal(lfxDigest(bundle), config.flowDigest)
  assert.equal(typeof workflow?.artifacts, 'function')
  return workflow.artifacts(result, { config, shared: {}, runId: result.run_id })
}

for (const kind of ['routine', 'deep']) {
  const composition = `inspection-${kind}`
  test(`${composition} 原生冻结包 details 同时供固定业务聊天和原报告使用`, async () => {
    const result = { run_id: runId, kind, status: 'incomplete', execution_status: 'completed', scope: { count: 1 }, checks: {
      status: { status: 'incomplete', items: [{ assetId: 1, ip: '192.0.2.1', status: 'unknown' }] },
    } }
    const original = await frozenArtifacts(composition, result)
    const current = inspection(result, original)
    assert.deepEqual(current.slice(1), original.slice(1))
    const details = JSON.parse(original.find(item => item.id === 'details').body)
    const report = current.find(item => item.id === 'report')
    assert.deepEqual(dataIsland(report.body, 'inspection-data'), { data: details, mode: 'report' })
    assertEnvelope(report.body, inspectionTemplate, true)
  })
}

const fixedFaultSha = '66bd9f4f368912d7ba2a63cd5fa9d3e0b52b0aad3fc16c692f40b888c1497168'
const fixedFaultSource = 'business:security-operations-expert@8b3ae70acbac876cb7605bcea6f5ba6fe287c96f'

function assertCompleteFaultTemplate(body) {
  // Recover all source bytes, not just the meta digest, stylesheet, or executable scripts.
  const authored = body.replace(/<meta http-equiv="Content-Security-Policy" content="[^"]+">/u, '')
    .replace(`<meta name="report-template-source" content="${fixedFaultSource}">`, '')
    .replace(`<meta name="report-template-sha256" content="${fixedFaultSha}">`, '')
    .replace(/(<title>)[^<]*(<\/title>)/u, '$1{{TITLE}}$2')
    .replace(/(<script type="application\/json" id="evidence-data">)\[\](<\/script>)/u, '$1{{EVIDENCE_DATA}}$2')
    .replace(/(<script id="fault-presentation-data" type="application\/json">)[\s\S]*?(<\/script>)/u, '$1__FAULT_PRESENTATION_DATA__$2')
  assert.equal(authored, faultTemplate.html)
  assert.equal(createHash('sha256').update(authored).digest('hex'), fixedFaultSha)
  assert.match(body, /data-fault-resource="print"/u)
  assert.match(body, /<input type="checkbox" data-print-raw>含原始证据/u)
  assert.match(body, /await window\.dsh\.requestResource\(action, 'report'\)/u)
  assert.match(body, /const includeRaw = printView && printRaw\.checked;\s*printEvidence\.querySelectorAll\('\[data-evidence-raw\]'\)\.forEach\(raw => \{ raw\.hidden = !includeRaw; \}\)/u)
  assert.match(body, /@media print\s*\{[\s\S]*?\.report-toc a,\.ref\) \{ display:none !important; \}[\s\S]*?\.print-control\) \{ display:none !important; \}/u)
}

function assertCandidateDetails(oldArtifacts, candidateArtifacts) {
  assert.deepEqual(candidateArtifacts.filter(item => item.id !== 'details'), oldArtifacts.filter(item => item.id !== 'details'))
  const old = oldArtifacts.find(item => item.id === 'details')
  const candidate = candidateArtifacts.find(item => item.id === 'details')
  const { report_template: base, ...oldEvidence } = JSON.parse(old.body)
  const { report_template: actual, base_report_template, ...evidence } = JSON.parse(candidate.body)
  assert.deepEqual(actual, { source: fixedFaultSource, path: faultTemplate.path, sha256: fixedFaultSha })
  assert.notEqual(base.sha256, actual.sha256)
  assert.deepEqual(base_report_template, base)
  assert.deepEqual(evidence, oldEvidence)
  assert.deepEqual({ ...candidate, body: candidate.body
    .replace(/\n  "report_template": \{[\s\S]*?\n  \},/u, '')
    .replace('\n  "base_report_template": ', '\n  "report_template": ') }, old)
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

test('新派生入口仅替换基础元数据，不重排其他明细字节，拒绝不明确的基础来源', () => {
  const { result, artifacts } = faultInputs('business-access')
  const [report, details, chat] = artifacts
  const base = { source: 'business:security-operations-expert', commit: 'base-commit', path: faultTemplate.path,
    sha256: '1'.repeat(64), rendererSha256: '2'.repeat(64) }
  const data = { ...result, nested: { report_template: base }, sample: 1, report_template: base }
  const withDetails = value => [report, { ...details, body: value }, chat]
  const original = withDetails(JSON.stringify(data, null, 2).replace('"sample": 1', '"sample": 1.00') + '\n')
  assert.strictEqual(fault(result, original)[1], original[1])
  assertCandidateDetails(fault(result, original), faultWithTemplateProvenance(result, original))
  for (const invalid of [result, { ...data, base_report_template: base }, { ...data, report_template: { ...base, sha256: fixedFaultSha } }]) {
    assert.throws(() => faultWithTemplateProvenance(result, withDetails(JSON.stringify(invalid, null, 2))), /基础模板元数据/u)
  }
  assert.throws(() => faultWithTemplateProvenance(result, withDetails(JSON.stringify(data))), /缺少唯一的基础模板元数据字段/u)
  const body = JSON.stringify(data, null, 2).replace('\n  "sample": 1,', '\n  "report_template": null,')
  assert.throws(() => faultWithTemplateProvenance(result, withDetails(body)), /缺少唯一的基础模板元数据字段/u)
  const member = `\n  "report_template": ${JSON.stringify(base, null, 2).replaceAll('\n', '\n  ')}`
  const nestedOnly = `{"run_id":"${runId}","kind":"business-access","nested":{${member}\n},"report_template":${JSON.stringify(base)}}`
  assert.throws(() => faultWithTemplateProvenance(result, withDetails(nestedOnly)), /不是顶层字段/u)
})

test('拒绝排故异 Run、异类型、异事实及错配回执，不恢复任何旧报告', () => {
  const { result, artifacts, projected, compact, doc } = faultInputs('business-access')
  const [report, details, chat] = artifacts
  assert.throws(() => fault(result, [report, details, { ...chat, body: doc({ ...projected, run_id: 'wrong' }, [compact]) }]), /与本 Run/)
  assert.throws(() => fault(result, [report, details, { ...chat, body: doc({ ...projected, kind: 'device-offline' }, [compact]) }]), /与本 Run/)
  assert.throws(() => fault(result, [report, details, { ...chat, body: doc({ ...projected, scope: {} }, [compact]) }]), /聊天投影不一致/)
  assert.throws(() => fault(result, [report, details, { ...chat, body: doc(projected, [{ ...compact, id: 'other' }]) }]), /聊天投影不一致/)
  assert.throws(() => fault(result, [report, details, { ...chat, body: '<html>旧版</html>' }]), /唯一的数据入口/)
})

for (const kind of ['business-access', 'device-offline']) {
  const composition = `troubleshooting-${kind}`
  test(`${composition} 直接复用原生冻结包输出的安全投影，不请求上游`, async () => {
    const result = {
      kind, run_id: runId, status: 'incomplete', scope: {},
      items: [
        { id: 'f-1', run_id: runId, check: 'soc-state', status: 'unknown', message: '只读观察待核实', raw_receipt_refs: [{ run_id: runId, receipt_id: 'r-1' }] },
        { id: 'foreign-fact', run_id: 'different-run' },
      ],
      raw_receipts: [{ id: 'r-1', raw: { status: 'sample', password: '不得进入展示' } }],
    }
    const original = await frozenArtifacts(composition, result)
    const projected = fault(result, original)
    const candidate = faultWithTemplateProvenance(result, original)
    assertCandidateDetails(projected, candidate)
    for (const id of ['report', 'chat']) assertCompleteFaultTemplate(candidate.find(item => item.id === id).body)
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
