#!/usr/bin/env node
// Offline release-asset verification. Never saves a draft, points a publication, or calls an upstream MCP.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { faultReportScratch } from './scratch.mjs'

const [mode, ...args] = process.argv.slice(2)
const commitFlag = args.indexOf('--business-commit')
const [, businessCommit] = commitFlag === -1 ? [] : args.splice(commitFlag, 2)
const [offlineVersion, ...extra] = args
assert.ok(!extra.length && ['--freeze', '--check', '--published'].includes(mode)
  && (commitFlag === -1 || /^[a-f0-9]{40}$/u.test(businessCommit ?? ''))
  && (mode !== '--published' || businessCommit)
  && (offlineVersion === undefined || (mode !== '--published' && /^[a-f0-9]{64}$/u.test(offlineVersion))),
  '用法：node verify-wiring.mjs --freeze|--check [配套离线发布版本] [--business-commit <完整业务提交>]；或 --published --business-commit <完整业务提交>')
const root = fileURLToPath(new URL('../../../', import.meta.url))
const program = process.env.HARNESS_PROGRAM_ROOT
assert.ok(program && isAbsolute(program), '需使用实际程序根 HARNESS_PROGRAM_ROOT')
const fromProgram = path => pathToFileURL(join(program, path)).href
const { freezeLfxBundle, lfxDigest, loadLfxBundle } = await import(fromProgram('platform/plugin/src/mcp/lfx-assets.ts'))
const { readCompositions, versionConfig } = await import(fromProgram('platform/plugin/src/mcp/compositions.ts'))
const { typedWorkflow } = await import(fromProgram('platform/plugin/src/mcp/lfx-runtime.ts'))
const { workflowRuns } = await import(fromProgram('platform/plugin/src/mcp/workflow-runs.ts'))
const ids = ['troubleshooting-device-offline', 'troubleshooting-business-access']
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const sha = value => createHash('sha256').update(value).digest('hex')
const base = id => join(root, 'mcp', 'compositions', id)
const network = () => { throw new Error('离线制品验证不调用外部服务') }
async function render(bundle, result) {
  const workflow = await typedWorkflow(bundle, network)
  assert.equal(typeof workflow?.artifacts, 'function', '冻结版本缺少产物入口')
  return await workflow.artifacts(result)
}
const noRetiredAlias = source => assert.doesNotMatch(source, /@mcp-shared\/fault-report-v3/u)
const index = join(root, 'mcp/compositions.json')
const { catalog } = readCompositions(index)

function verifyPairedOfflineReport(config, offlineDigest, requiredVersion) {
  const dependencies = config.options?.fixedDependencies?.filter(item => item.compositionId === ids[0])
  assert.equal(dependencies?.length, 1, '业务访问必须且仅固定一个设备离线版本')
  const [{ versionId }] = dependencies
  const child = versionConfig(catalog, ids[0], versionId)
  assert.equal(lfxDigest(loadLfxBundle(root, ids[0], child, catalog)), child.flowDigest)
  if (requiredVersion) {
    assert.equal(versionId, requiredVersion, '业务访问未绑定配套设备离线发布版本')
    assert.equal(child.flowDigest, offlineDigest, '配套设备离线发布包与已验收候选不一致')
  }
  return { version: versionId, digest: child.flowDigest, paired: versionId === requiredVersion && child.flowDigest === offlineDigest }
}

function verifyReportMetadata(compositionId, artifacts, source, time) {
  const meta = {
    'fault-template-source': source.commit,
    'fault-template-renderer-sha256': source.rendererSha256,
    'report-template-source': `${source.source}@${source.commit}`,
    'report-template-sha256': source.sha256,
  }
  for (const { id, body } of artifacts) {
    if (time) {
      const data = body.match(/<script id="fault-presentation-data" type="application\/json">([\s\S]*?)<\/script>/u)?.[1]
      assert.deepEqual(JSON.parse(data).report.scope.time, time, `${compositionId}/${id} 未保留近期日志初查窗口`)
    }
    for (const [name, value] of Object.entries(meta)) {
      assert.deepEqual([...body.matchAll(new RegExp(`<meta name="${name}" content="([^"]+)">`, 'gu'))].map(match => match[1]),
        [value], `${compositionId}/${id} 的 ${name} 不一致`)
    }
  }
}

function verifyReportScripts(report, chat, rendererSha256) {
  assert.ok(report.includes('Content-Security-Policy') && !chat.includes('Content-Security-Policy'))
  for (const name of ['renderer', 'runtime']) {
    const pattern = new RegExp(`<script data-fault-${name}>([\\s\\S]*?)<\\/script>`, 'u')
    const script = report.match(pattern)?.[1]
    assert.ok(script && chat.match(pattern)?.[1] === script)
    assert.ok(report.includes(`'sha256-${createHash('sha256').update(script).digest('base64')}'`))
    if (name === 'renderer') assert.equal(sha(script), rendererSha256)
  }
}

const expectedSource = (await import(pathToFileURL(join(base(ids[0]), 'src/generated/fault-report/index.mjs')).href)).templateSource
assert.match(expectedSource.commit, /^[a-f0-9]{40}$/u)
if (businessCommit) assert.equal(expectedSource.commit, businessCommit, '包内模板来源与本次业务交付提交不一致')
assert.deepEqual(expectedSource, (await import(pathToFileURL(join(base(ids[1]), 'src/generated/fault-report/index.mjs')).href)).templateSource)
const offline = json(join(base(ids[0]), 'composition.json'))
const requiredOfflineVersion = mode === '--published' ? offline.publishedVersionId : offlineVersion
const scratchRoot = faultReportScratch()
const scratch = mkdtempSync(join(scratchRoot, 'fault-report-wiring-'))
const checks = []
try {
  for (const id of ids) {
    const record = json(join(base(id), 'composition.json'))
    const published = record.published
    const config = mode === '--published' ? published : { ...(record.draft ?? published), flowDigest: undefined }
    const bundle = loadLfxBundle(root, id, config, catalog)
    const digest = lfxDigest(bundle)
    if (mode === '--published') assert.equal(digest, published.flowDigest)
    if (mode === '--freeze') assert.equal(freezeLfxBundle(root, id, config), digest)
    const fixed = { ...config, flowDigest: digest }
    if (mode !== '--check') assert.deepEqual(loadLfxBundle(root, id, fixed, catalog), bundle)
    if (id === ids[1]) {
      checks[0].referencedByBusinessAccess = verifyPairedOfflineReport(config, checks[0].digest, requiredOfflineVersion)
    }
    noRetiredAlias(bundle.typescript)
    const kind = id.slice('troubleshooting-'.length)
    const runId = `run-00000000-0000-4000-8000-${String(checks.length + 1).padStart(12, '0')}`
    const time = { query_window: null, initial_log_window: { from: '2025-12-31T23:50:00Z', to: '2026-01-01T00:00:00Z' } }
    const result = { kind, run_id: runId, generated_at: '2026-01-01T00:00:00Z', status: 'incomplete', items: [], raw_receipts: [], ...(kind === 'business-access' ? { scope: { time } } : {}) }
    const fromFrozen = await render(bundle, result)
    const [report, details, chat] = fromFrozen
    assert.deepEqual(fromFrozen.map(item => item.id), ['report', 'details', 'chat'])
    assert.deepEqual(fromFrozen.map(item => item.filename), [`${kind}-report.html`, `${kind}-details.json`, `${kind}-report-chat.html`])
    const detailsBody = JSON.parse(details.body)
    const source = detailsBody.report_template
    assert.deepEqual(source, expectedSource, `${id} 冻结 details 的模板来源不一致`)
    if (mode !== '--published') {
      const artifactHashes = items => items.map(({ body, ...fields }) => ({ ...fields, sha256: sha(body) }))
      assert.deepEqual(artifactHashes(fromFrozen), artifactHashes(await render(loadLfxBundle(root, id, { ...config, flowDigest: undefined }, catalog), result)), `${id} 冻结制品与候选入口不一致`)
    }
    verifyReportMetadata(id, [report, chat], source, kind === 'business-access' ? time : undefined)
    assert.equal(detailsBody.run_id, result.run_id)
    assert.ok(Buffer.byteLength(chat.body) <= 256 * 1024)
    verifyReportScripts(report.body, chat.body, source.rendererSha256)
    const historical = record.versions.map(item => {
      const cfg = versionConfig(catalog, id, item.versionId)
      assert.ok(cfg.flowDigest)
      assert.equal(lfxDigest(loadLfxBundle(root, id, cfg, catalog)), cfg.flowDigest)
      return item.versionId
    })
    const prior = record.versions.findLast(item => item.config.flowDigest !== digest)
    assert.ok(prior, '需要可回读的上一版报告冻结包')
    const old = loadLfxBundle(root, id, prior.config, catalog)
    const oldItems = await render(old, result)
    const oldDetails = JSON.parse(oldItems.find(item => item.id === 'details').body)
    assert.match(oldDetails.report_template.commit, /^[a-f0-9]{40}$/u)
    assert.ok(oldItems.find(item => item.id === 'report').body.includes(`name="fault-template-source" content="${oldDetails.report_template.commit}"`))
    // Synthetic terminal record only: the platform reads stored artifact bytes, not the current renderer.
    assert.equal(oldDetails.run_id, runId)
    const stored = join(scratch, '.hep/state/mcp/runs', `${runId}.json`)
    mkdirSync(dirname(stored), { recursive: true })
    writeFileSync(stored, JSON.stringify({ engine: 'workflow', status: 'completed', run_id: runId,
      version: { versionId: prior.versionId }, result, nodes: {}, artifacts: oldItems }))
    const runs = workflowRuns(scratch)
    assert.equal(runs.inspect(runId).version.versionId, prior.versionId)
    for (const { id: artifactId, filename, contentType, body } of oldItems) {
      assert.deepEqual(runs.artifact(runId, artifactId), { filename, contentType, body })
    }
    checks.push({ id, digest, executionSha256: sha(bundle.typescript), source, currentPublished: record.publishedVersionId,
      historyReplayVersion: prior.versionId, frozenVersionsReadable: historical.length, savedArtifactReplay: 'byte-identical, isolated fixture' })
  }
  console.log(JSON.stringify({ mode, bundles: checks }, null, 2))
} finally {
  if (realpathSync(scratch).startsWith(resolve(scratchRoot) + sep + 'fault-report-wiring-') && realpathSync(scratch) === scratch) {
    rmSync(scratch, { recursive: true })
  }
}
