import assert from 'node:assert/strict'
import { existsSync, globSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { parseEvaluationDocument } from '@harness-engineering-platform/hep-assets/evaluation-document'
import { businessAgentsRoot } from '@harness-engineering-platform/hep-context/workspace'

const repository = process.env.HARNESS_ASSET_ROOT

test('安全运营当前评估来源完整，业务 Case 与单一事实源保持一致', () => {
  assert.ok(repository, '测试需要 HARNESS_ASSET_ROOT')
  const evaluation = join(businessAgentsRoot(repository), 'agents/security-operations-expert/evaluation.md')
  const agent = dirname(evaluation)
  const text = readFileSync(evaluation, 'utf8')
  const loaded = parseEvaluationDocument(text)
  const headings = [...text.matchAll(/^#### (U-[A-Z0-9-]+) (.+)$/gm)]
  const sourceIds = headings.map(match => match[1])
  assert.equal(existsSync(join(agent, 'definition.md')), false)
  assert.deepEqual(loaded.case_ids, sourceIds)
  assert.equal(new Set(sourceIds).size, sourceIds.length)
  assert.ok(sourceIds.length > 0)
  for (const [index, id] of sourceIds.entries()) {
    assert.match(id, /^U-[A-Z]+-\d{3}$/)
    const item = loaded.cases[id]
    assert.deepEqual(Object.keys(item).sort(), ['case_id', 'expected_behavior', 'inputs', 'title'])
    assert.equal(item.title, headings[index][2])
    assert.ok(item.inputs.length && item.inputs.every(input => input.trim()))
    assert.ok(item.expected_behavior.trim())
  }
  assert.ok(loaded.catalog.every(item => item.scene && item.scene !== '未分组'))
  const sourceFast = headings.filter((match, index) => {
    const block = text.slice(match.index + match[0].length, headings[index + 1]?.index ?? text.length)
    return block.trimStart().startsWith('**评估档位：** `fast`')
  }).map(match => match[1])
  assert.deepEqual(loaded.catalog.filter(item => item.fast).map(item => item.case_id), sourceFast)
  for (const retired of ['**执行器', '**工具边界', '**副作用预算', 'Experiment 评估选择',
    'T-MIGRATION-SOURCE', 'T-DSH-LOAD-CYCLE', 'T-CONTRACT-STATIC', 'T-CONTRACT-LIVE']) {
    assert.equal(text.includes(retired), false)
  }
  assert.deepEqual(globSync('EXP-*/evaluation/plan.yaml', { cwd: join(repository, 'evolution/experiments') }), [])
})
