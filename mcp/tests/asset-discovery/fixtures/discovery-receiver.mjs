import assert from 'node:assert/strict'

export const input = { ranges: '192.0.2.0/30', excluded_ranges: '192.0.2.1' }
export const scope = { includedRanges: input.ranges, excludedRanges: input.excluded_ranges, autoAdopt: false }
export const previewId = '1234567890'.repeat(26), taskId = '1234567890'.repeat(25) + '1234567891'
export const findingId = '9223372036854775803'
export const testHash = 'private-fixture-hash'
export const op = { plan: 'create_soc_discovery_tasks', scope: 'get_soc_discovery_tasks_scope', start: 'start_soc_discovery_tasks', task: 'get_soc_discovery_tasks_by_task_id' }

export function discoveryReceiver(t, fields = {}) {
  const calls = []
  const read = Promise.withResolvers()
  t.after(() => read.resolve())
  const task = status => `{"id":${taskId},"status":"${status}","total":3,"doneCount":3,"adoptedCount":0,"pendingCount":1,"unreachableCount":2,"coverageJson":${JSON.stringify(`{"previewTaskId":${previewId},${JSON.stringify(scope).slice(1)}`)}}`
  const soc = Object.assign(async (source, operation, args, signal, expected) => {
    assert.equal(source, 'ai-soc-master'); assert.equal(expected, 'fixture-soc'); signal.throwIfAborted()
    calls.push([operation, args])
    let data
    switch (operation) {
      case op.plan:
        assert.deepEqual(args, scope)
        data = `{"taskId":${previewId},"stage":"preview","previewHash":"${testHash}",${JSON.stringify(scope).slice(1)}`
        break
      case op.scope:
        assert.deepEqual(args, { taskId: previewId })
        data = `{"taskId":${previewId},"stage":"preview","canStart":true,"requiresConfirmation":true,"previewHash":"${testHash}",${JSON.stringify(scope).slice(1)}`
        break
      case op.start:
        assert.deepEqual(args, { taskId: previewId, body: { previewHash: testHash } })
        data = `{"taskId":${taskId},"task":${task('running')}}`
        break
      case op.task:
        assert.deepEqual(args, { taskId })
        await read.promise
        data = `{"task":${task('done')},"findings":[{"findingId":${findingId},"taskId":${taskId},"ip":"192.0.2.2","alive":1,"identifyStatus":"done"${Object.keys(fields).length ? "," + JSON.stringify(fields).slice(1, -1) : ""}}]}`
        break
      default: assert.fail(`unexpected operation ${operation}`)
    }
    return { content: [{ type: 'text', text: `{"code":200,"data":${data}}` }] }
  }, { fingerprint: () => 'fixture-soc' })
  return { soc, read, calls }
}
