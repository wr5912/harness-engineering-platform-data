import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { text } from 'node:stream/consumers'
import { fileURLToPath } from 'node:url'

const fixture = fileURLToPath(new URL('./fixtures/python_fixture.py', import.meta.url))

export function pythonFixture(mode, value) {
  const python = process.env.HEP_LFX_PYTHON
  assert.ok(python, '威胁研判测试需要工作区 LFX Python 解释器')
  const output = execFileSync(python, ['-B', fixture, mode], {
    encoding: 'utf8', input: JSON.stringify(value ?? null), maxBuffer: 16 * 1024 * 1024, timeout: 60_000,
  })
  return mode === 'tests' ? output : JSON.parse(output)
}

export async function evidenceReferences(value) {
  const python = process.env.HEP_LFX_PYTHON
  assert.ok(python, '威胁研判测试需要工作区 LFX Python 解释器')
  const child = spawn(python, ['-B', fixture, 'references'], { signal: AbortSignal.timeout(60_000) })
  const done = Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)])
  child.stdin.end(JSON.stringify(value))
  const [[status], output, errors] = await done
  assert.equal(status, 0, errors)
  return JSON.parse(output)
}
