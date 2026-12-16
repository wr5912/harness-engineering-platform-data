#!/usr/bin/env node
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { faultReportScratch } from './scratch.mjs'

const [mode, ...args] = process.argv.slice(2)
const commitFlag = args.indexOf('--business-commit')
const [, businessCommit] = commitFlag === -1 ? [] : args.splice(commitFlag, 2)
const [offlineVersion, ...extra] = args
assert.ok(!extra.length && ['--freeze', '--check', '--published'].includes(mode)
  && (commitFlag === -1 || /^[a-f0-9]{40}$/u.test(businessCommit ?? ''))
  && (offlineVersion === undefined || mode !== '--published' && /^[a-f0-9]{64}$/u.test(offlineVersion)),
'用法：node verify-wiring.mjs --freeze|--check [配套设备离线版本] [--business-commit <完整业务提交>]，或 --published')
const root = fileURLToPath(new URL('../../../', import.meta.url))
const host = file => import(pathToFileURL(join(process.env.HARNESS_PROGRAM_ROOT, 'packages/host/hep-mcp', file)))
const { readCompositions, versionConfig } = await host('contracts/composition-catalog.ts')
const { lfxDigest } = await host('contracts/lfx-bundle-digest.ts')
const { loadDraftLfxBundle, loadLfxBundle, persistLfxBundle } = await host('src/lfx-assets.ts')
const { catalog } = readCompositions(join(root, 'mcp/compositions.json'))
const offline = catalog.compositions.find(entry => entry.id === 'troubleshooting-device-offline')
const business = catalog.compositions.find(entry => entry.id === 'troubleshooting-business-access')
const expectedSource = JSON.parse(readFileSync(new URL('../diagnostic/fault-report-source.json', import.meta.url), 'utf8'))
const sha = value => createHash('sha256').update(value).digest('hex')
if (businessCommit) assert.equal(expectedSource.commit, businessCommit)
const checks = []
for (const entry of [offline, business]) {
  const config = mode === '--published' ? entry.published : entry.draft ?? entry.published
  const bundle = mode === '--published' ? loadLfxBundle(root, entry.id, config, catalog) : loadDraftLfxBundle(root, entry.id, config, catalog)
  assert.equal(bundle.typescript, undefined)
  assert.equal(bundle.schemaVersion, 2)
  assert.equal(bundle.flow.metadata.hep.hooks.artifacts, 'report.artifacts')
  assert.deepEqual(JSON.parse(bundle.resources.fault_report_source), expectedSource)
  assert.equal(sha(bundle.resources.fault_report_template), expectedSource.sha256)
  const renderer = bundle.resources.fault_report_template.match(/<script data-fault-renderer>([\s\S]*?)<\/script>/u)?.[1]
  assert.ok(renderer)
  assert.equal(sha(renderer), expectedSource.rendererSha256)
  const digest = mode === '--freeze' ? persistLfxBundle(root, entry.id, bundle, catalog) : lfxDigest(bundle)
  if (mode === '--published') assert.equal(digest, config.flowDigest)
  const result = { id: entry.id, digest, source: expectedSource }
  if (entry === business) {
    const dependencies = config.options?.fixedDependencies?.filter(item => item.compositionId === offline.id)
    assert.equal(dependencies?.length, 1, '业务访问须绑定一个设备离线固定版本')
    const [{ versionId }] = dependencies
    const child = versionConfig(catalog, offline.id, versionId)
    if (mode === '--published' || offlineVersion) {
      assert.equal(versionId, mode === '--published' ? offline.publishedVersionId : offlineVersion)
      assert.equal(child.flowDigest, checks[0].digest)
    }
    result.fixedOfflineVersion = { versionId, digest: child.flowDigest }
  }
  checks.push(result)
}
console.log(JSON.stringify({ mode, bundles: checks }, null, 2))
