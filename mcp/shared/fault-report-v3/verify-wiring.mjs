#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { syncReportTemplates } from '../../sync-report-templates.mjs'

export async function verifyPublishedReportTemplates(data, program, businessCommit) {
  const host = file => import(pathToFileURL(join(program, 'packages/host/hep-mcp', file)).href)
  const [{ readCompositions }, { lfxDependencies, loadLfxBundle }] = await Promise.all([
    host('contracts/composition-catalog.ts'), host('src/lfx-assets.ts'),
  ])
  const { catalog } = readCompositions(join(data, 'mcp/compositions.json'))
  const source = readFileSync(join(data, 'mcp/shared/diagnostic/fault-report-source.json'), 'utf8')
  const inspection = readFileSync(join(data, 'mcp/shared/inspection/report-template.json'), 'utf8')
  const fault = readFileSync(join(data, 'mcp/shared/diagnostic/fault-report.html'), 'utf8')
  if (businessCommit) {
    assert.equal(JSON.parse(source).commit, businessCommit)
    assert.equal(JSON.parse(inspection).source, `business:security-operations-expert@${businessCommit}`)
  }
  const inspectionResources = { inspection_template: inspection }
  const faultResources = { fault_report_source: source, fault_report_template: fault }
  const releases = [
    ['inspection-routine', 'routine.artifacts', inspectionResources],
    ['inspection-deep', 'deep.artifacts', inspectionResources],
    ['troubleshooting-device-offline', 'report.artifacts', faultResources],
    ['troubleshooting-business-access', 'report.artifacts', faultResources],
  ]
  const checks = []
  for (const [id, hook, resources] of releases) {
    const entry = catalog.compositions.find(item => item.id === id)
    assert.ok(entry?.published?.flowDigest, `${id} 缺少报告发布制品`)
    const bundle = loadLfxBundle(data, id, entry.published, catalog)
    assert.equal(bundle.schemaVersion, 2)
    assert.equal(bundle.typescript, undefined)
    assert.equal(bundle.flow.metadata.hep.hooks.artifacts, hook, `${id} 的发布包报告钩子不同`)
    for (const [key, bytes] of Object.entries(resources)) {
      assert.ok(bundle.resources?.[key] === bytes, `${id} 的冻结报告资源与同批投影不同：${key}`)
    }
    if (id === 'troubleshooting-business-access') {
      const offline = 'troubleshooting-device-offline'
      const child = catalog.compositions.find(item => item.id === offline)
      const linked = lfxDependencies(data, entry.published, bundle).filter(item => item.compositionId === offline)
      assert.equal(linked.length, 1, '业务访问须绑定一个设备离线固定版本')
      assert.equal(linked[0].versionId, child.publishedVersionId, '业务访问绑定的设备离线版本与当前发布不同')
    }
    checks.push({ id, version: entry.publishedVersionId, digest: entry.published.flowDigest })
  }
  return { businessCommit, bundles: checks }
}

export async function verifyReportPublications(data, program, business, commit) {
  syncReportTemplates(data, business, commit)
  return verifyPublishedReportTemplates(data, program, commit)
}

if (import.meta.main) {
  const { values } = parseArgs({ options: { published: { type: 'boolean' }, 'business-commit': { type: 'string' } } })
  assert.ok(values.published && (values['business-commit'] === undefined || /^[a-f0-9]{40}$/u.test(values['business-commit'])),
    '用法：node verify-wiring.mjs --published [--business-commit <完整业务提交>]')
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  console.log(JSON.stringify(await verifyPublishedReportTemplates(root, process.env.HARNESS_PROGRAM_ROOT, values['business-commit']), null, 2))
}
