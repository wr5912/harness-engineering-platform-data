import assert from 'node:assert/strict'
import test from 'node:test'
import { businessAccessArtifacts } from '../src/report-artifacts.ts'

test('旅程报告与聊天保留本次近期日志初查窗及历史窗语义', () => {
  const window = { from: '2026-11-26T00:52:00Z', to: '2026-11-26T01:02:00Z' }
  const timeSamples = [
    [{ query_window: null, initial_log_window: { ...window, note: '只投影起止时间' } },
      { query_window: null, initial_log_window: window }],
    [{ query_window: window }, { query_window: window }],
    [{ query_window: null }, { query_window: null }],
  ]
  for (const [time, expected] of timeSamples) {
    const runId = 'journey-fault-report-time'
    const [report, details, chat] = businessAccessArtifacts({
      kind: 'business-access', run_id: runId, items: [], scope: { time },
    })
    assert.deepEqual(JSON.parse(details.body).scope.time, time)
    for (const { body } of [report, chat]) {
      const data = body.match(/<script id="fault-presentation-data" type="application\/json">([\s\S]*?)<\/script>/u)?.[1]
      assert.ok(data, '旅程报告必须携带呈现数据')
      const payload = JSON.parse(data)
      assert.equal(payload.report.run_id, runId)
      assert.deepEqual(payload.report.scope.time, expected)
    }
  }
})
