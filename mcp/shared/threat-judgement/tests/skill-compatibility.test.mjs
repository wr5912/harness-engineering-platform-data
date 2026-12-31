import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { businessAgentsRoot } from '@harness-engineering-platform/hep-context/workspace'
import { readCompositions } from '@harness-engineering-platform/hep-mcp/composition-catalog'
import { validateCompositionValue } from '@harness-engineering-platform/hep-mcp/composition-contract'
import { loadFrozenLfxBundle } from '@harness-engineering-platform/hep-mcp/lfx-frozen-assets'
import { threatSkillExamples } from '../skill-contract.mjs'

const root = fileURLToPath(new URL('../../../..', import.meta.url))

function frozenSubmissionContract() {
  const { catalog } = readCompositions(join(root, 'mcp/compositions.json'))
  const entry = catalog.compositions.find(item => item.id === 'threat-judgement-submit')
  assert.ok(entry?.published?.flowDigest, '研判提交缺少当前发布制品')
  return loadFrozenLfxBundle(root, entry.id, entry.published.flowDigest, catalog).contract
}

test('业务 Skill 的研判提交示例符合当前冻结合同', () => {
  const skill = join(businessAgentsRoot(root), 'agents/security-operations-expert/dsh-home/skills/threat-analysis')
  const contract = frozenSubmissionContract()
  const examples = threatSkillExamples(readFileSync(join(skill, 'SKILL.md'), 'utf8'),
    readFileSync(join(skill, 'references/tool-contract.md'), 'utf8'))
  for (const example of examples) validateCompositionValue(contract, 'input', example)
})

test('示例与新合同混用旧版本或非法修正时，仍逐条交给冻结合同校验', () => {
  const contract = frozenSubmissionContract()
  const run_id = 'run-11111111-1111-4111-8111-111111111111'
  const decision = { verdict: '可疑', primary_result: '证据不足', summary: '仅用于合同样例', confidence_score: 0.5,
    chain_stage: '持久化', chain_support_refs: ['R001'] }
  const examples = [
    { run_id, outcome: { kind: 'result_v3', decision } },
    { run_id, outcome: { kind: 'result_v2', decision } },
    { run_id, outcome: { kind: 'repair_v3', failed_run_id: run_id, patch: { actions: [], facts: [] } } },
  ]
  const reference = ['next_pending: true', ...examples.map(example => ['```json', JSON.stringify(example), '```'].join('\n'))].join('\n')
  assert.deepEqual(threatSkillExamples('读取 references/tool-contract.md 并提交 `result_v3`。', reference), examples)
  assert.doesNotThrow(() => validateCompositionValue(contract, 'input', examples[0]))
  for (const example of examples.slice(1)) assert.throws(() => validateCompositionValue(contract, 'input', example))
})
