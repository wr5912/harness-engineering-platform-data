import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { readCompositions } from '@harness-engineering-platform/hep-mcp/composition-catalog'
import { validateCompositionValue } from '@harness-engineering-platform/hep-mcp/composition-contract'

const root = fileURLToPath(new URL('../../../..', import.meta.url))
const program = process.env.HARNESS_PROGRAM_ROOT
assert.ok(program, '请从工作区环境入口运行编排测试')
const { resolveComposition } = await import(pathToFileURL(join(program, 'tests/support/composition-runtime.mjs')).href)
const noSoc = { lfxAdapter: async () => assert.fail('解析冻结合同时不访问 SOC') }

test('取证和提交的纯 Python 冻结候选共同支持精简研判及单字段修正', async () => {
  const { catalog } = readCompositions(`${root}/mcp/compositions.json`)
  const entries = ['threat-evidence', 'threat-judgement-submit'].map(id => catalog.compositions.find(entry => entry.id === id))
  const [prepare, submit] = await Promise.all(entries.map(({ draft, published }) => {
    const { provider: _provider, ...candidate } = draft ?? published
    return resolveComposition(root, candidate, catalog, noSoc, { candidate: true, publishing: true })
  }))
  assert.equal(prepare.config.toolName, 'prepare_threat_evidence')
  assert.equal(submit.config.toolName, 'submit_threat_judgement')
  assert.doesNotThrow(() => validateCompositionValue(prepare.contract, 'input', { incident_id: 'INC-20261010-000001' }))
  assert.doesNotThrow(() => validateCompositionValue(prepare.contract, 'input', { next_pending: true }))
  assert.throws(() => validateCompositionValue(prepare.contract, 'input', { incident_id: 'INC-20261010-000001', next_pending: true }))

  const run_id = 'run-12345678-1234-4234-8234-123456789abc'
  const decision = { verdict: '可疑', primary_result: '证据不足', summary: '待核实目标连接', confidence_score: 0.5 }
  const validate = outcome => validateCompositionValue(submit.contract, 'input', { run_id, outcome })
  assert.doesNotThrow(() => validate({ kind: 'result_v3', decision }))
  assert.doesNotThrow(() => validate({ kind: 'repair_v3', failed_run_id: run_id, patch: { actions: [] } }))
  assert.doesNotThrow(() => validate({ kind: 'repair_v3', failed_run_id: run_id, patch: { decision } }))
  assert.doesNotThrow(() => validate({ kind: 'repair_v3', failed_run_id: run_id, patch: {
    next_steps: [{ technique: 'T1078', technique_name: '有效账户', description: '核查受影响账号是否被继续使用' }],
  } }))
  assert.throws(() => validate(JSON.stringify({ kind: 'result_v3', decision })))
  assert.throws(() => validate({ kind: 'result_v2', decision }))
  assert.throws(() => validate({ kind: 'repair_v2', failed_run_id: run_id, patch: { actions: [] } }))
  assert.throws(() => validate({ kind: 'repair_v3', failed_run_id: run_id, patch: { actions: [], facts: [] } }))
  const finding = { type: '周期性连接', nature: '可疑异常', description: '本案记录中的观测', evidence_refs: ['R001'] }
  assert.doesNotThrow(() => validate({ kind: 'result_v3', decision: { ...decision, findings: [finding] } }))
  assert.throws(() => validate({ kind: 'result_v3', decision: { ...decision, secondary: finding } }))
  assert.throws(() => validate({ kind: 'result_v3', decision: { ...decision, findings: [{ ...finding, evidence_refs: ['R001', 'R001'] }] } }))

  for (const { bundle } of [prepare, submit]) {
    assert.equal(bundle.schemaVersion, 2)
    assert.equal(bundle.typescript, undefined)
    assert.deepEqual(Object.keys(bundle.children), [])
    assert.equal(bundle.contract.responseMode, 'complete')
  }
})
