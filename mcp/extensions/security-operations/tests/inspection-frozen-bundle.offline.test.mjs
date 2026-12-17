import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { readCompositions } from '@harness-engineering-platform/hep-mcp/composition-catalog'
import { loadFrozenLfxBundle } from '@harness-engineering-platform/hep-mcp/lfx-frozen-assets'

const root = process.env.HARNESS_ASSET_ROOT
const { catalog } = readCompositions(join(root, 'mcp/compositions.json'))
const entries = new Map(catalog.compositions.map(entry => [entry.id, entry]))

for (const [name, children] of [
  ['baseline', []], ['reachability', []], ['vulnerabilities', []],
  ['routine', ['baseline', 'reachability']], ['deep', ['routine', 'vulnerabilities']],
]) {
  const id = `inspection-${name}`
  test(`${id} 的发布合同使用纯 Python 冻结包与明确子版本`, () => {
    const { published } = entries.get(id)
    const bundle = loadFrozenLfxBundle(root, id, published.flowDigest, catalog)
    assert.equal(bundle.schemaVersion, 2)
    assert.equal(bundle.typescript, undefined)
    assert.equal(bundle.contract.responseMode, 'accepted')
    assert.equal(typeof bundle.modules[name], 'string')
    assert.deepEqual(Object.keys(bundle.children).sort(), children.map(child => {
      const childId = `inspection-${child}`
      return `${childId}:${entries.get(childId).publishedVersionId}`
    }).sort())
    for (const child of Object.values(bundle.children)) {
      assert.equal(child.schemaVersion, 2)
      assert.equal(child.typescript, undefined)
    }
  })
}
