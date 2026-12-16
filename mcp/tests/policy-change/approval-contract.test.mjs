import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const fixture = fileURLToPath(new URL('./fixtures/approval_contract.py', import.meta.url))
const program = process.env.HARNESS_PROGRAM_ROOT
  ?? fileURLToPath(new URL('../../../../../harness-engineering-platform/', import.meta.url))

for (const [suite, description] of [
  ['ApprovalEvidenceTests', '审批证据核对原任务、在办节点和审批身份'],
  ['ConfirmedApprovalTests', '审批仅一次，未知回执或不符身份时停止'],
]) {
  test(description, () => {
    const python = process.env.HEP_LFX_PYTHON ?? process.env.HEP_PYTHON
    assert.ok(python, '策略审批测试需要工作区 Python 解释器')
    execFileSync(python, ['-B', fixture, suite], {
      env: { ...process.env, HARNESS_PROGRAM_ROOT: program },
      timeout: 15_000,
      stdio: 'pipe',
    })
  })
}
