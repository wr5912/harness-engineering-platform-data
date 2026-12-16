import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const path = fileURLToPath(new URL('../../../shared/inspection/tests/fixtures/test_inspection.py', import.meta.url))

export function testInspectionPython(label, suite) {
  test(label, () => {
    const python = process.env.HEP_LFX_PYTHON
    assert.ok(python, '巡检测试需要工作区 LFX Python 解释器')
    execFileSync(python, ['-B', path, '-v', suite], { encoding: 'utf8', timeout: 60_000 })
  })
}
