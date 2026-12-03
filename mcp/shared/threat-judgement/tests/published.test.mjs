import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { readCompositions } from '../../../../../../harness-engineering-platform/platform/plugin/src/mcp/compositions.ts'
import { resolveComposition } from '../../../../../../harness-engineering-platform/platform/plugin/src/mcp/composition-version.ts'
import { validateCompositionValue } from '../../../../../../harness-engineering-platform/platform/plugin/src/mcp/composition-contract.ts'

const root = fileURLToPath(new URL('../../../..', import.meta.url))
const noSoc = { lfxAdapter: async () => assert.fail('解析冻结合同时不访问 SOC') }

test('现行发布的取证和提交包共同支持精简研判及单字段修正', async () => {
  const { catalog } = readCompositions(`${root}/mcp/compositions.json`)
  const entries = ['threat-evidence', 'threat-judgement-submit'].map(id => catalog.compositions.find(entry => entry.id === id))
  const [prepare, submit] = await Promise.all(entries.map(async ({ id, published }) => {
    assert.ok(published?.flowDigest, `${id} 缺少现行发布制品`)
    return resolveComposition(root, published, catalog, noSoc, { published: true })
  }))
  assert.doesNotThrow(() => validateCompositionValue(prepare.contract, 'input', { incident_id: 'INC-20261010-000001' }))

  const run_id = 'run-12345678-1234-4234-8234-123456789abc'
  const decision = { verdict: '可疑', primary_result: '证据不足', summary: '待核实目标连接', confidence_score: 0.5 }
  const validate = outcome => validateCompositionValue(submit.contract, 'input', { run_id, outcome })
  assert.doesNotThrow(() => validate({ kind: 'result_v2', decision }))
  assert.doesNotThrow(() => validate({ kind: 'repair_v2', failed_run_id: run_id, patch: { actions: [] } }))
  assert.doesNotThrow(() => validate({ kind: 'repair_v2', failed_run_id: run_id, patch: {
    next_steps: [{ technique: 'T1078', technique_name: '有效账户', description: '核查受影响账号是否被继续使用' }],
  } }))
  assert.throws(() => validate(JSON.stringify({ kind: 'result_v2', decision })))
  assert.throws(() => validate({ kind: 'result', judgement: decision }))
  assert.throws(() => validate({ kind: 'repair_v2', failed_run_id: run_id, patch: { actions: [], facts: [] } }))

  const skill = await readFile(new URL('../../../../../business-agents/agents/security-operations-expert/dsh/workspace/.agents/skills/threat-analysis/SKILL.md', import.meta.url), 'utf8')
  for (const kind of ['result_v2', 'repair_v2']) assert.ok(skill.includes(`kind:"${kind}"`), `业务 Skill 缺少 ${kind}`)
  const algorithm = source => source.match(/base_commit: "[a-f0-9]{40}", candidate: false, sha256: "[a-f0-9]{64}"/)?.[0]
  assert.ok(algorithm(prepare.bundle.typescript), '取证冻结包缺少算法来源')
  assert.equal(algorithm(prepare.bundle.typescript), algorithm(submit.bundle.typescript), '取证和提交必须使用同一算法制品')
})
