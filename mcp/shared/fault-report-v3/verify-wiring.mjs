#!/usr/bin/env node
// Offline release-asset verification. Never saves a draft, points a publication, or calls an upstream MCP.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [mode, ...extra] = process.argv.slice(2)
assert.ok(!extra.length && (mode === '--freeze' || mode === '--check'), '用法：node verify-wiring.mjs --freeze|--check')
const root = fileURLToPath(new URL('../../../', import.meta.url))
const program = process.env.HARNESS_PROGRAM_ROOT
assert.ok(program && isAbsolute(program), '需使用实际程序根 HARNESS_PROGRAM_ROOT')
const fromProgram = path => pathToFileURL(join(program, path)).href
const { freezeLfxBundle, lfxDigest, loadLfxBundle } = await import(fromProgram('platform/plugin/src/mcp/lfx-assets.ts'))
const { readCompositions, versionConfig } = await import(fromProgram('platform/plugin/src/mcp/compositions.ts'))
const { workflowRuns } = await import(fromProgram('platform/plugin/src/mcp/workflow-runs.ts'))
const ids = ['troubleshooting-business-access', 'troubleshooting-device-offline']
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const sha = value => createHash('sha256').update(value).digest('hex')
const base = id => join(root, 'mcp', 'compositions', id)
const network = () => { throw new Error('离线制品验证不调用外部服务') }
const noRetiredAlias = source => assert.doesNotMatch(source, /@mcp-shared\/fault-report-v3/u)
const { catalog } = readCompositions(join(root, 'mcp/compositions.json'))
const scratchRoot = join(base(ids[0]), '.local')
mkdirSync(scratchRoot, { recursive: true })
assert.equal(realpathSync(scratchRoot), resolve(scratchRoot), '离线工作目录不得经过软链接')
const scratch = mkdtempSync(join(scratchRoot, 'fault-report-wiring-'))
const checks = []
try {
  const index = join(root, 'mcp/compositions.json')
  mkdirSync(join(scratch, 'mcp'), { recursive: true })
  copyFileSync(index, join(scratch, 'mcp/compositions.json'))
  for (const { path } of json(index).compositions) {
    const source = dirname(join(root, 'mcp', path))
    const destination = dirname(join(scratch, 'mcp', path))
    mkdirSync(destination, { recursive: true })
    for (const entry of readdirSync(source)) {
      if (!['composition.json', 'src', 'assets', 'flow.json'].includes(entry)) continue
      cpSync(join(source, entry), join(destination, entry), { recursive: true })
    }
  }
  const output = execFileSync(process.execPath, [join(program, 'platform/mcp/security-operations/build.mjs')], {
    encoding: 'utf8', env: { ...process.env, HARNESS_ASSET_ROOT: scratch, TMPDIR: scratch },
  }).trim()
  const pluginFile = join(output, 'plugin.js')
  const plugin = await import(pathToFileURL(pluginFile).href)
  noRetiredAlias(readFileSync(pluginFile, 'utf8'))
  const extension = {}, assetRoot = process.env.HARNESS_ASSET_ROOT
  let cleanup
  process.env.HARNESS_ASSET_ROOT = root
  try {
    plugin.apply({ platformMcp: { compositionExtension: extension, servers: { get: () => [] }, dispatch: network }, effect: fn => { cleanup = fn() } })
    assert.equal(extension.id, 'security-operations-compositions')
    const expectedWorkflows = new Set(catalog.compositions.flatMap(entry => [entry.draft, entry.published, ...(entry.versions ?? []).map(item => item.config)]).flatMap(config => config?.workflow ? [config.workflow] : []))
    assert.deepEqual(new Set(Object.keys(extension.workflows)), expectedWorkflows)
    for (const id of ids) {
      const workflow = extension.workflows[id]
      const record = json(join(base(id), 'composition.json'))
      const published = record.published
      const fresh = loadLfxBundle(root, id, { ...published, flowDigest: undefined })
      const digest = lfxDigest(fresh)
      assert.equal(workflow.native.digest({ ...published, flowDigest: undefined }), digest)
      if (mode === '--freeze') assert.equal(freezeLfxBundle(root, id, published), digest)
      const fixed = { ...published, flowDigest: digest }
      const bundle = loadLfxBundle(root, id, fixed)
      assert.deepEqual(bundle, fresh)
      noRetiredAlias(bundle.typescript)
      const kind = id.slice('troubleshooting-'.length)
      const runId = `run-00000000-0000-4000-8000-${String(checks.length + 1).padStart(12, '0')}`
      const result = { kind, run_id: runId, generated_at: '2026-01-01T00:00:00Z', status: 'incomplete', items: [], raw_receipts: [] }
      const fromFrozen = await workflow.artifacts(result, { runId: result.run_id, shared: { lfxBundle: bundle }, config: fixed })
      const fromExtension = await workflow.artifacts(result)
      assert.deepEqual(fromFrozen, fromExtension)
      const [report, details, chat] = fromFrozen
      assert.deepEqual(fromFrozen.map(item => item.id), ['report', 'details', 'chat'])
      assert.deepEqual(fromFrozen.map(item => item.filename), [`${kind}-report.html`, `${kind}-details.json`, `${kind}-report-chat.html`])
      const source = JSON.parse(details.body).report_template
      assert.match(report.body, new RegExp(`name="fault-template-source" content="${source.commit}"`))
      assert.match(chat.body, new RegExp(`name="fault-template-source" content="${source.commit}"`))
      assert.equal(JSON.parse(details.body).run_id, result.run_id)
      assert.ok(Buffer.byteLength(chat.body) <= 256 * 1024)
      assert.ok(report.body.includes('Content-Security-Policy') && !chat.body.includes('Content-Security-Policy'))
      for (const name of ['renderer', 'runtime']) {
        const pattern = new RegExp(`<script data-fault-${name}>([\\s\\S]*?)<\\/script>`, 'u')
        const script = report.body.match(pattern)?.[1]
        assert.ok(script && chat.body.match(pattern)?.[1] === script)
        assert.ok(report.body.includes(`'sha256-${createHash('sha256').update(script).digest('base64')}'`))
        if (name === 'renderer') assert.equal(sha(script), source.rendererSha256)
      }
      const historical = record.versions.map(item => {
        const cfg = versionConfig(catalog, id, item.versionId)
        assert.ok(cfg.flowDigest)
        assert.equal(lfxDigest(loadLfxBundle(root, id, cfg)), cfg.flowDigest)
        return item.versionId
      })
      const old = loadLfxBundle(root, id, published)
      const oldItems = await workflow.artifacts(result, { runId: result.run_id, shared: { lfxBundle: old }, config: published })
      assert.notEqual(JSON.parse(oldItems.find(item => item.id === 'details').body).report_template.commit, source.commit)
      // Synthetic terminal record only: the platform reads stored artifact bytes, not the current renderer.
      assert.equal(JSON.parse(oldItems.find(item => item.id === 'details').body).run_id, runId)
      const stored = join(scratch, 'mcp/.local/runs', `${runId}.json`)
      mkdirSync(dirname(stored), { recursive: true })
      writeFileSync(stored, JSON.stringify({ engine: 'workflow', status: 'completed', run_id: runId,
        version: { versionId: record.publishedVersionId }, result, nodes: {}, artifacts: oldItems }))
      const runs = workflowRuns(scratch)
      assert.equal(runs.inspect(runId).version.versionId, record.publishedVersionId)
      for (const { id: artifactId, filename, contentType, body } of oldItems) {
        assert.deepEqual(runs.artifact(runId, artifactId), { filename, contentType, body })
      }
      checks.push({ id, digest, executionSha256: sha(bundle.typescript), template: source.sha256, oldPublished: record.publishedVersionId,
        oldFrozenVersionsReadable: historical.length, savedArtifactReplay: 'byte-identical, isolated fixture' })
    }
    console.log(JSON.stringify({ extension: { workflows: expectedWorkflows.size, sha256: sha(readFileSync(pluginFile)) }, bundles: checks }, null, 2))
  } finally {
    cleanup?.()
    if (assetRoot === undefined) delete process.env.HARNESS_ASSET_ROOT
    else process.env.HARNESS_ASSET_ROOT = assetRoot
  }
} finally {
  if (realpathSync(scratch).startsWith(resolve(scratchRoot) + sep + 'fault-report-wiring-') && realpathSync(scratch) === scratch) {
    rmSync(scratch, { recursive: true })
  }
}
