import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { create } from '../src/index.ts'

globalThis.fetch = () => assert.fail('离线夹具不能访问网络')
export const OPERATION = 'get_correlate_incident_judge_pending'
export const ROOT_RUN = 'run-00000000-0000-4000-8000-000000001000'
export const id = number => `INC-20260101-${String(number).padStart(6, '0')}`
export const run = number => `run-00000000-0000-4000-8000-${String(number).padStart(12, '0')}`
const fixed = { compositionId: 'threat-analysis', versionId: 'a'.repeat(64) } // 仅测试内的版本替身
export const config = { connections: { correlate: 'fixture-correlate' }, options: { fixedDependencies: [fixed] } }
export const page = (rows, code = 200) => ({ structuredContent: { code, data: { rows } } })
export const row = number => ({ incidentId: id(number) })
export const reportBody = '<!doctype html><title>良性原报告</title>'
export const report = caseRunId => ({ id: `report-${caseRunId}`, filename: 'report.html', contentType: 'text/html',
  bytes: Buffer.byteLength(reportBody, 'utf8'), sha256: createHash('sha256').update(reportBody).digest('hex') })
export const completed = { status: 'completed', claim_status: 'claimed',
  delivery: { status: 'completed', markdown: '良性报告摘要', report_html: '不应透出' } }
export const conflict = { status: 'claim_failed', claim_status: 'rejected', error_code: 409, skip_pending_candidate: true }

export function fixture({ reply = page([row(1), row(2), row(3)]), outcomes = {}, defaultOutcome = completed, discovery,
  reportMode = 'matched', signal = new AbortController().signal } = {}) {
  const calls = [], events = [], reads = []
  const soc = Object.assign(async (connection, operation, args, signal, expectedFingerprint) => {
    assert.equal(connection, 'fixture-correlate')
    assert.equal(operation, OPERATION)
    assert.equal(args.previewPriority, false)
    assert.equal(expectedFingerprint, 'fixture-fingerprint')
    signal.throwIfAborted()
    events.push('get')
    reads.push(args)
    const value = typeof reply === 'function' ? reply(args) : reply
    if (value instanceof Error) throw value
    return value
  }, {
    fingerprint: () => 'fixture-fingerprint',
    describe: async (connection, operation, signal) => {
      assert.equal(connection, 'fixture-correlate')
      assert.equal(operation, OPERATION)
      signal.throwIfAborted()
      events.push('describe')
      if (discovery instanceof Error) throw discovery
      return discovery ?? { readonly: true, fingerprint: 'fixture-fingerprint' }
    },
  })
  const workflow = create(soc)
  const input = { batch_size: 1 }
  const context = {
    runId: ROOT_RUN, shared: workflow.prepare(input, config, signal), signal, call: work => work(),
    async composition(selected, arg) {
      assert.deepEqual(selected, fixed)
      assert.deepEqual(Object.keys(arg), ['incident_id'])
      assert.match(arg.incident_id, /^INC-\d{8}-\d{6}$/)
      calls.push(arg.incident_id)
      const outcome = outcomes[arg.incident_id] ?? defaultOutcome
      if (typeof outcome === 'function') return outcome(arg)
      if (outcome instanceof Error) throw outcome
      const caseRunId = run(calls.length)
      const item = { incident_id: arg.incident_id, run_id: caseRunId, ...outcome }
      if (outcome === completed) {
        const description = report(caseRunId)
        const { id, filename, contentType } = description
        if (reportMode !== 'missing') this.shared.threat_artifacts.set(id, { id, filename, contentType, body: reportBody })
        item.report = { ...description, ...(reportMode === 'bad-digest' ? { sha256: 'b'.repeat(64) } : {}), body: '不应透出' }
      }
      return { run_id: ROOT_RUN, status: outcome.status, results: [item] }
    },
  }
  return { workflow, input, context, calls, events, reads }
}

export async function componentBatch(f) {
  const { workflow: { components }, input, context } = f
  let selection = await components.listPending(input, config, context)
  if (selection.route === 'ready') {
    do {
      assert.ok(f.calls.length < 100, '只处理固定首页')
      const candidate = components.selectCandidate(selection, config, context)
      selection = await components.runCandidate(candidate, config, context)
    } while (selection.route === 'next')
  }
  return components.finish(selection, config, context)
}
