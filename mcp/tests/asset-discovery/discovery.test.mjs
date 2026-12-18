import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { loadDraftLfxBundle } from '../../../../../harness-engineering-platform/packages/host/hep-mcp/src/lfx-authoring.ts'
import { lfxRuntimeDirectory } from '../../../../../harness-engineering-platform/packages/host/hep-mcp/contracts/lfx-runtime-layout.ts'

const root = fileURLToPath(new URL('../../../', import.meta.url))
const program = fileURLToPath(new URL('../../../../../harness-engineering-platform/', import.meta.url))
const fixture = fileURLToPath(new URL('./fixtures/discovery_fixture.py', import.meta.url))
const entry = JSON.parse(readFileSync(new URL('../../compositions/asset-discovery/composition.json', import.meta.url)))
const bundle = loadDraftLfxBundle(root, entry.id, entry.draft ?? entry.published)

function replay(sample = false) {
  const python = process.env.HEP_LFX_PYTHON
  assert.ok(python, '请先通过统一入口加载锁定的 LFX Runtime')
  const response = spawnSync(python, ['-B', fixture, lfxRuntimeDirectory(program), ...(sample ? ['--sample'] : ['-v'])],
    { input: JSON.stringify(bundle), encoding: 'utf8', timeout: 30_000 })
  if (response.error) throw response.error
  assert.equal(response.status, 0, response.stderr)
  return sample ? response.stdout : response.stderr
}

if (process.argv.includes('--sample')) {
  process.stdout.write(replay(true))
} else {
  test('Python 资产发现保持当前编排的分支、回执、权限与产物合同', t => {
    t.diagnostic(replay().trim())
  })
}
