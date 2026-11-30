#!/usr/bin/env node
// Offline release-asset verification. Never saves a draft, points a publication, or calls an upstream MCP.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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
const { workflowRuns } = await import(fromProgram('platform/plugin/src/mcp/workflow-runs.ts'))
const ids = ['troubleshooting-device-offline', 'troubleshooting-business-access']
const json = file => JSON.parse(readFileSync(file, 'utf8'))
const sha = value => createHash('sha256').update(value).digest('hex')
const base = id => join(root, 'mcp', 'compositions', id)
const network = () => { throw new Error('离线制品验证不调用外部服务') }
const noRetiredAlias = source => assert.doesNotMatch(source, /@mcp-shared\/fault-report-v3/u)
const index = join(root, 'mcp/compositions.json')
const { catalog } = readCompositions(index)
const scratchRoot = join(root, '.local')
const expectedSource = (await import(pathToFileURL(join(base(ids[0]), 'src/generated/fault-report/index.mjs')).href)).templateSource
assert.match(expectedSource.commit, /^[a-f0-9]{40}$/u)
if (businessCommit) assert.equal(expectedSource.commit, businessCommit, '包内模板来源与本次业务交付提交不一致')
assert.deepEqual(expectedSource, (await import(pathToFileURL(join(base(ids[1]), 'src/generated/fault-report/index.mjs')).href)).templateSource)
const offline = json(join(base(ids[0]), 'composition.json'))
const requiredOfflineVersion = mode === '--published' ? offline.publishedVersionId : offlineVersion
mkdirSync(scratchRoot, { recursive: true })
assert.equal(realpathSync(scratchRoot), resolve(scratchRoot), '离线工作目录不得经过软链接')
const scratch = mkdtempSync(join(scratchRoot, 'fault-report-wiring-'))
const checks = []
try {
  // Narrow the isolated build to this release pair. Do not read or build in-flight inspection edits.
  const catalogIndex = json(index)
  const releaseEntries = catalogIndex.compositions.filter(({ id }) => ids.includes(id))
  assert.equal(releaseEntries.length, ids.length)
  mkdirSync(join(scratch, 'mcp'), { recursive: true })
  writeFileSync(join(scratch, 'mcp/compositions.json'), JSON.stringify({ ...catalogIndex, compositions: releaseEntries }))
  for (const { path } of releaseEntries) {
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
    assert.deepEqual(Object.keys(extension.workflows).sort(), [...ids].sort())
    for (const id of ids) {
      const workflow = extension.workflows[id]
      const record = json(join(base(id), 'composition.json'))
      const published = record.published
      const config = mode === '--published' ? published : { ...(record.draft ?? published), flowDigest: undefined }
      const bundle = loadLfxBundle(root, id, config)
      const digest = lfxDigest(bundle)
      assert.equal(workflow.native.digest(config), digest)
      if (mode === '--published') assert.equal(digest, published.flowDigest)
      if (mode === '--freeze') assert.equal(freezeLfxBundle(root, id, config), digest)
      const fixed = { ...config, flowDigest: digest }
      if (mode !== '--check') assert.deepEqual(loadLfxBundle(root, id, fixed), bundle)
      if (id === ids[1]) {
        const dependencies = config.options?.fixedDependencies?.filter(item => item.compositionId === ids[0])
        assert.equal(dependencies?.length, 1, '业务访问必须且仅固定一个设备离线版本')
        const [dependency] = dependencies
        const child = versionConfig(catalog, ids[0], dependency.versionId)
        const childBundle = loadLfxBundle(root, ids[0], child)
        assert.equal(lfxDigest(childBundle), child.flowDigest)
        if (requiredOfflineVersion) {
          assert.equal(dependency.versionId, requiredOfflineVersion, '业务访问未绑定配套设备离线发布版本')
          assert.equal(child.flowDigest, checks[0].digest, '配套设备离线发布包与已验收候选不一致')
        }
        checks[0].referencedByBusinessAccess = { version: dependency.versionId, digest: child.flowDigest,
          paired: dependency.versionId === requiredOfflineVersion && child.flowDigest === checks[0].digest }
      }
      noRetiredAlias(bundle.typescript)
      const kind = id.slice('troubleshooting-'.length)
      const runId = `run-00000000-0000-4000-8000-${String(checks.length + 1).padStart(12, '0')}`
      const time = { query_window: null, initial_log_window: { from: '2025-12-31T23:50:00Z', to: '2026-01-01T00:00:00Z' } }
      const result = { kind, run_id: runId, generated_at: '2026-01-01T00:00:00Z', status: 'incomplete', items: [], raw_receipts: [],
        ...(kind === 'business-access' ? { scope: { time } } : {}) }
      const fromFrozen = await workflow.artifacts(result, { runId: result.run_id, shared: { lfxBundle: bundle }, config: fixed })
      const [report, details, chat] = fromFrozen
      assert.deepEqual(fromFrozen.map(item => item.id), ['report', 'details', 'chat'])
      assert.deepEqual(fromFrozen.map(item => item.filename), [`${kind}-report.html`, `${kind}-details.json`, `${kind}-report-chat.html`])
      const detailsBody = JSON.parse(details.body)
      const source = detailsBody.report_template
      assert.deepEqual(source, expectedSource, `${id} 冻结 details 的模板来源不一致`)
      if (mode !== '--published') {
        const artifactHashes = items => items.map(({ body, ...fields }) => ({ ...fields, sha256: sha(body) }))
        assert.deepEqual(artifactHashes(fromFrozen), artifactHashes(await workflow.artifacts(result)), `${id} 冻结制品与候选入口不一致`)
      }
      for (const { id: artifactId, body } of [report, chat]) {
        if (kind === 'business-access') {
          const data = body.match(/<script id="fault-presentation-data" type="application\/json">([\s\S]*?)<\/script>/u)?.[1]
          assert.deepEqual(JSON.parse(data).report.scope.time, time, `${id}/${artifactId} 未保留近期日志初查窗口`)
        }
        for (const [name, value] of Object.entries({
          'fault-template-source': source.commit,
          'fault-template-renderer-sha256': source.rendererSha256,
          'report-template-source': `${source.source}@${source.commit}`,
          'report-template-sha256': source.sha256,
        })) {
          assert.deepEqual([...body.matchAll(new RegExp(`<meta name="${name}" content="([^"]+)">`, 'gu'))].map(match => match[1]),
            [value], `${id}/${artifactId} 的 ${name} 不一致`)
        }
      }
      assert.equal(detailsBody.run_id, result.run_id)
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
      const prior = record.versions.findLast(item => item.config.flowDigest !== digest)
      assert.ok(prior, '需要可回读的上一版报告冻结包')
      const old = loadLfxBundle(root, id, prior.config)
      const oldItems = await workflow.artifacts(result, { runId: result.run_id, shared: { lfxBundle: old }, config: prior.config })
      const oldDetails = JSON.parse(oldItems.find(item => item.id === 'details').body)
      assert.match(oldDetails.report_template.commit, /^[a-f0-9]{40}$/u)
      assert.ok(oldItems.find(item => item.id === 'report').body.includes(`name="fault-template-source" content="${oldDetails.report_template.commit}"`))
      // Synthetic terminal record only: the platform reads stored artifact bytes, not the current renderer.
      assert.equal(oldDetails.run_id, runId)
      const stored = join(scratch, 'mcp/.local/runs', `${runId}.json`)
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
    console.log(JSON.stringify({ mode, extension: { workflows: ids.length, sha256: sha(readFileSync(pluginFile)) }, bundles: checks }, null, 2))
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
