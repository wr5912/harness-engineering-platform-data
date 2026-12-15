import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { readCompositions } from '../../../../../../harness-engineering-platform/platform/plugin/src/mcp/compositions.ts'
import { resolveComposition } from '../../../../../../harness-engineering-platform/platform/plugin/src/mcp/composition-version.ts'
import { validateCompositionValue } from '../../../../../../harness-engineering-platform/platform/plugin/src/mcp/composition-contract.ts'
import { threatSkillExamples } from '../skill-contract.mjs'

const root = fileURLToPath(new URL('../../../..', import.meta.url))
const noSoc = { lfxAdapter: async () => assert.fail('解析冻结合同时不访问 SOC') }

test('现行发布的取证和提交包共同支持精简研判及单字段修正', async () => {
  const { catalog } = readCompositions(`${root}/mcp/compositions.json`)
  const entries = ['threat-evidence', 'threat-judgement-submit'].map(id => catalog.compositions.find(entry => entry.id === id))
  for (const { id, versions } of entries) {
    const versionDir = `${root}/mcp/compositions/${id}/versions`
    const digests = [...new Set(versions.map(({ config }) => config.flowDigest))].sort()
    assert.deepEqual((await readdir(versionDir)).sort(), digests)
    for (const digest of digests) {
      const bundle = JSON.parse(await readFile(`${versionDir}/${digest}/bundle.json`, 'utf8'))
      assert.match(bundle.typescript, /threat-evidence\/typescript-v1/)
      assert.doesNotMatch(bundle.typescript, /composition_pipeline\.py|algorithms\.generated|startWorker/)
    }
  }
  const [prepare, submit] = await Promise.all(entries.map(async ({ id, published }) => {
    assert.ok(published?.flowDigest, `${id} 缺少现行发布制品`)
    return resolveComposition(root, published, catalog, noSoc, { published: true })
  }))
  assert.doesNotThrow(() => validateCompositionValue(prepare.contract, 'input', { incident_id: 'INC-20261010-000001' }))
  assert.doesNotThrow(() => validateCompositionValue(prepare.contract, 'input', { next_pending: true }))
  assert.throws(() => validateCompositionValue(prepare.contract, 'input', { incident_id: 'INC-20261010-000001', next_pending: true }))

  const run_id = 'run-12345678-1234-4234-8234-123456789abc'
  const decision = { verdict: '可疑', primary_result: '证据不足', summary: '待核实目标连接', confidence_score: 0.5 }
  const validate = outcome => validateCompositionValue(submit.contract, 'input', { run_id, outcome })
  assert.doesNotThrow(() => validate({ kind: 'result_v2', decision }))
  assert.doesNotThrow(() => validate({ kind: 'repair_v2', failed_run_id: run_id, patch: { actions: [] } }))
  assert.doesNotThrow(() => validate({ kind: 'repair_v2', failed_run_id: run_id, patch: { decision } }))
  assert.doesNotThrow(() => validate({ kind: 'repair_v2', failed_run_id: run_id, patch: {
    next_steps: [{ technique: 'T1078', technique_name: '有效账户', description: '核查受影响账号是否被继续使用' }],
  } }))
  assert.throws(() => validate(JSON.stringify({ kind: 'result_v2', decision })))
  assert.throws(() => validate({ kind: 'result', judgement: decision }))
  assert.throws(() => validate({ kind: 'repair_v2', failed_run_id: run_id, patch: { actions: [], facts: [] } }))

  const skillDirectory = new URL('../../../../../business-agents/agents/security-operations-expert/dsh/workspace/.agents/skills/threat-analysis/', import.meta.url)
  const [skill, reference] = await Promise.all(['SKILL.md', 'references/tool-contract.md']
    .map(path => readFile(new URL(path, skillDirectory), 'utf8')))
  for (const submission of threatSkillExamples(skill, reference)) validateCompositionValue(submit.contract, 'input', submission)
  for (const { bundle } of [prepare, submit]) {
    assert.match(bundle.typescript, /threat-evidence\/typescript-v1/)
    assert.doesNotMatch(bundle.typescript, /algorithms\.generated|threat_judgement_worker\.py/)
  }
})
