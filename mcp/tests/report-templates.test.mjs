import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import inspection from '../shared/inspection/report-template.json' with { type: 'json' }
import faultSource from '../shared/diagnostic/fault-report-source.json' with { type: 'json' }
import { verifyPublishedReportTemplates } from '../shared/fault-report-v3/verify-wiring.mjs'

const data = fileURLToPath(new URL('../..', import.meta.url))
const program = process.env.HARNESS_PROGRAM_ROOT
const host = path => import(pathToFileURL(join(program, 'packages/host/hep-mcp', path)).href)
const { publishCompositionVersion, readCompositions, writeCompositions } = await host('contracts/composition-catalog.ts')
const { lfxDigest } = await host('contracts/lfx-bundle-digest.ts')
const { resolveComposition } = await import(pathToFileURL(join(program, 'tests/support/composition-runtime.mjs')).href)
const { createCompositionProviderRegistry } = await host('src/composition-providers.ts')
const { catalog } = readCompositions(join(data, 'mcp/compositions.json'))
const fault = readFileSync(new URL('../shared/diagnostic/fault-report.html', import.meta.url), 'utf8')
const runId = 'run-00000000-0000-4000-8000-000000000001'
const islandData = (body, id) => JSON.parse(body.match(new RegExp(`<script id="${id}" type="application/json">([\\s\\S]*?)</script>`))[1])
const scripts = html => [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gu)]
  .filter(match => !match[1].includes('application/json')).map(match => match[2])

function assertCsp(body, template) {
  assert.deepEqual(scripts(body), scripts(template))
  const hashes = scripts(template).map(script => `'sha256-${createHash('sha256').update(script).digest('base64')}'`)
  assert.ok(body.includes(`script-src ${hashes.join(' ')};`), '报告 CSP 须与当前模板的展示脚本完全对应')
}

async function publishedArtifacts(id, value) {
  const config = catalog.compositions.find(entry => entry.id === id)?.published
  assert.ok(config?.flowDigest)
  const lfxAdapter = async () => assert.fail('交付报告制品不得访问上游')
  const providers = createCompositionProviderRegistry('report-template-test')
  const lfxWorkflows = catalog.compositions.filter(({ published }) => published?.provider?.id === config.provider.id)
    .map(({ published }) => published.workflow)
  providers.register({ ...config.provider, ownerId: 'report-template-test', contractVersion: 1, lfxWorkflows, runtime: { lfxAdapter } })
  const resolved = await resolveComposition(data, config, catalog, { lfxAdapter, providerSnapshot: providers.snapshot }, { published: true })
  assert.equal(resolved.bundle.schemaVersion, 2)
  assert.equal(resolved.bundle.typescript, undefined)
  assert.equal(lfxDigest(resolved.bundle), config.flowDigest)
  return resolved.workflow.artifacts(value, { config, shared: {}, runId })
}

for (const kind of ['routine', 'deep']) {
  test(`${kind} 现行巡检报告使用同 Run 明细和业务模板，保留 Markdown`, async () => {
    const result = { run_id: runId, kind, status: 'incomplete', execution_status: 'completed', scope: { count: 1 }, checks: {
      status: { status: 'incomplete', items: [{ assetId: 1, ip: '192.0.2.1', hostname: '样例 </script><不可信标签>', status: 'unknown' }] },
    } }
    const artifacts = await publishedArtifacts(`inspection-${kind}`, result)
    assert.deepEqual(artifacts.map(item => item.id), ['report', 'details', 'chat', 'markdown'])
    const [report, details] = artifacts
    assert.deepEqual(islandData(report.body, 'inspection-data'), { data: JSON.parse(details.body), mode: 'report' })
    assert.doesNotMatch(report.body, /<不可信标签>/u)
    assertCsp(report.body, inspection.html)
    const authored = report.body.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/u, '')
      .replace(`<meta name="report-template-source" content="${inspection.source}">`, '')
      .replace(`<meta name="report-template-sha256" content="${inspection.sha256}">`, '')
      .replace(/(<script[^>]*id="inspection-data"[^>]*>)[\s\S]*?(<\/script>)/u, '$1__SECURITY_INSPECTION_DATA__$2')
    assert.equal(authored, inspection.html)
    assert.equal(createHash('sha256').update(authored).digest('hex'), inspection.sha256)
  })
}

test('现行排故报告保留完整回执，聊天仅节选回执并拒绝结论本身超限', async () => {
  const raw = '业务样例'.repeat(12_000)
  const result = { kind: 'device-offline', run_id: runId, scope: { asset: { ip: '192.0.2.1' } },
    unified_conclusion: { incidentSummary: '连通性未确认' }, items: [{ id: 'fact-1', run_id: runId,
      raw_receipt_refs: [{ receipt_id: 'r-1', run_id: runId }] }],
    raw_receipts: [{ id: 'r-1', raw: { description: raw, apiKey: '敏感夹具' } }] }
  const [report, details, chat] = await publishedArtifacts('troubleshooting-device-offline', result)
  const full = islandData(report.body, 'fault-presentation-data')
  const compact = islandData(chat.body, 'fault-presentation-data')
  assert.deepEqual(JSON.parse(details.body).report_template, faultSource)
  assert.equal(full.receipts[0].content.description, raw)
  assert.equal(compact.receipts[0].truncated, true)
  assert.deepEqual(compact.report, full.report)
  assert.ok(Buffer.byteLength(chat.body) <= 256 * 1024)
  assert.doesNotMatch(report.body + chat.body, /敏感夹具/u)
  assertCsp(report.body, fault)
  assert.deepEqual(scripts(chat.body), scripts(fault))
  await assert.rejects(publishedArtifacts('troubleshooting-device-offline', {
    ...result, unified_conclusion: { incidentSummary: '界'.repeat(90_000) },
  }), /排故聊天正文超过 256 KiB/u)
})

test('投影正确时仍拒绝实际发布包内嵌的另一个报告来源', async t => {
  const stage = mkdtempSync(join(tmpdir(), 'hep-report-stale-publication-'))
  t.after(() => rmSync(stage, { recursive: true, force: true }))
  cpSync(join(data, 'mcp'), join(stage, 'mcp'), { recursive: true, filter: path => !path.includes('/node_modules/') })
  const { loadDraftLfxBundle, loadLfxBundle, persistLfxBundle } = await host('src/lfx-assets.ts')
  const catalogFile = join(stage, 'mcp/compositions.json')
  const { catalog: staged, revision } = readCompositions(catalogFile)
  const id = 'troubleshooting-business-access'
  const entry = staged.compositions.find(item => item.id === id)
  const alternative = 'mcp/shared/diagnostic/stale-fault-source.json'
  const oldSource = JSON.stringify({ ...faultSource, commit: 'b'.repeat(40) })
  writeFileSync(join(stage, alternative), oldSource)
  const flowFile = join(stage, 'mcp/compositions', id, 'flow.json')
  const flow = JSON.parse(readFileSync(flowFile, 'utf8'))
  flow.metadata.hep.resources.fault_report_source = '@mcp/shared/diagnostic/stale-fault-source.json'
  writeFileSync(flowFile, JSON.stringify(flow))
  const previous = entry.published
  const candidate = loadDraftLfxBundle(stage, id, previous, staged)
  const flowDigest = persistLfxBundle(stage, id, candidate, staged)
  publishCompositionVersion(entry, { ...previous, flowDigest }, previous.implementation)
  writeCompositions(catalogFile, staged, revision)
  const current = readCompositions(catalogFile).catalog
  const published = current.compositions.find(item => item.id === id).published
  assert.equal(loadLfxBundle(stage, id, published, current).resources.fault_report_source, oldSource)
  await assert.rejects(verifyPublishedReportTemplates(stage, program, faultSource.commit), /冻结报告资源与同批投影不同：fault_report_source/u)
})
