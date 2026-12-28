import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, history, html, input, list, page, report, resource, row } from './report-fixture.mjs'

const terminalIds = ['root/report-result', 'root/blocked-result']

test('历史研判报告经原生 LFX 只构建所选分支的一个终点', { timeout: 45_000 }, async t => {
  for (const [name, expected, options, matched] of [
    ['匹配后只读取该事件报告', 'completed', {}, true],
    ['阻断后不读取报告', 'blocked', { historyReply: history(page([row, row])) }, false],
    ['报告读取失败仍只有一个终点', 'failed', { reportReply: resource(html, 'application/json') }, true],
  ] as const) {
    await t.test(name, async () => {
      const run = fixture(options)
      const result = await run.run()
      const terminal = matched ? terminalIds[0] : terminalIds[1]
      const requests: [string, object][] = [[list, { incidentId: input.incident_id }]]
      if (matched) requests.push([report, { judgementId: input.judgement_id }])
      assert.deepEqual(run.requests, requests)
      assert.deepEqual(run.progress.filter(([node]) => terminalIds.includes(node)), [[terminal, 'running'], [terminal, 'completed']])
      assert.equal(result.status, expected)
      assert.equal(run.artifacts.length, expected === 'completed' ? 1 : 0)
    })
  }
})
