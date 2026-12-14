import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const program = process.env.HARNESS_PROGRAM_ROOT
if (!program) throw new Error('需要 HARNESS_PROGRAM_ROOT')
const { businessModule, DIAGNOSTIC_EVIDENCE_IMPORT } = await import(
  createRequire(join(program, 'packages/host/hep-assets/package.json')).resolve('@harness-engineering-platform/hep-assets/business-module')
)

test('按工作区登记的公开导出和内容摘要装载故障证据模块', async () => {
  const { file } = businessModule(process.env.HARNESS_ASSET_ROOT, DIAGNOSTIC_EVIDENCE_IMPORT)
  const diagnostic = await import(pathToFileURL(file).href)
  assert.equal(typeof diagnostic.normalizeDiagnosticAtoms, 'function')
  assert.equal(typeof diagnostic.diagnosticTime, 'function')
  assert.equal(typeof diagnostic.evaluateCandidate, 'function')
  assert.ok(Array.isArray(diagnostic.candidateStates))
})
