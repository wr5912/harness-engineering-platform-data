import { createInterface } from 'node:readline'
import { config, conflict, fixture, id, page, row } from './fixtures.mjs'

const lines = createInterface({ input: process.stdin })
let current
for await (const line of lines) {
  try {
    const value = JSON.parse(line)
    let result
    if (value.case) {
      current = fixture({
        ...(value.case === 'empty' ? { reply: page([]) } : {}),
        ...(value.case === 'malformed' ? { reply: { data: { total: 1 } } } : {}),
        ...(value.case === 'conflict_then_completed' ? { outcomes: { [id(1)]: conflict } } : {}),
        ...(value.case === 'unknown' ? { defaultOutcome: new Error('良性模拟无回执') } : {}),
        ...(value.case === 'all_conflict' ? { defaultOutcome: conflict, reply: ({ pageNum, pageSize }) =>
          page(Array.from({ length: pageSize }, (_, i) => row((pageNum - 1) * pageSize + i + 1))) } : {}),
      })
      result = { input: current.input }
    } else if (value.action === 'component') {
      result = await current.workflow.components[value.name](value.input, config, current.context)
    } else if (value.action === 'test-observations') {
      result = { calls: current.calls, events: current.events }
    } else if (value.action === 'test-artifacts') {
      result = current.workflow.artifacts(value.result, current.context)
    } else if (value.action !== 'progress') {
      throw new Error('离线流程出现非预期回调。')
    }
    process.stdout.write(JSON.stringify({ value: result ?? null }) + '\n')
  } catch (error) {
    process.stdout.write(JSON.stringify({ error: error.message }) + '\n')
  }
}
