import assert from 'node:assert/strict'
import { test } from 'node:test'
import { create } from '../src/index.ts'

const config = (await import('../composition.json', { with: { type: 'json' } })).default.draft
const runId = 'run-00000000-0000-4000-8000-000000000001'
const singleRunId = 'run-00000000-0000-4000-8000-000000000002'
const range = { ranges: '192.0.2.0/30', excluded_ranges: '192.0.2.1' }
const single = { ranges: '192.0.2.2' }
const previewId = '9223372036854775801', executionId = '9223372036854775802', findingId = '9223372036854775803'
const op = {
  probe: 'create_soc_asset_probe', identify: 'create_soc_discovery_identify', plan: 'create_soc_discovery_tasks',
  scope: 'get_soc_discovery_tasks_scope', start: 'start_soc_discovery_tasks', task: 'get_soc_discovery_tasks_by_task_id',
}
const scope = { includedRanges: range.ranges, excludedRanges: range.excluded_ranges, autoAdopt: false }
const secret = 'REDACT-ME-TEST-STRING'
const previewHash = 'preview-fixture-value'
const raw = (data, container = 'content') => ({ [container]: [{ type: 'text', text: `{"code":200,"data":${data}}` }] })
const text = data => raw(JSON.stringify(data))
const coverage = () => `{"previewTaskId":${previewId},"includedRanges":"${range.ranges}","excludedRanges":"${range.excluded_ranges}","autoAdopt":false}`
function task({ id = executionId, status = 'done', counts = '{"total":3,"doneCount":3,"adoptedCount":0,"pendingCount":1,"unreachableCount":2}' } = {}) {
  return `{"id":${id},"status":"${status}","coverageJson":${JSON.stringify(coverage())},${counts.slice(1)}`
}
const answers = {
  [op.plan]: () => raw(`{"taskId":${previewId},"stage":"preview","previewHash":"${previewHash}",${JSON.stringify(scope).slice(1)}`),
  [op.scope]: args => {
    assert.equal(args.taskId, previewId)
    return { contents: [{ uri: 'fixture:soc-scope', text: `{"code":200,"data":{"taskId":${previewId},"stage":"preview","requiresConfirmation":true,"canStart":true,"previewHash":"${previewHash}",${JSON.stringify(scope).slice(1)}}` }] }
  },
  [op.start]: args => {
    assert.deepEqual(args, { taskId: previewId, body: { previewHash } })
    return raw(`{"taskId":${executionId},"task":${task()}}`)
  },
  [op.task]: args => {
    assert.equal(args.taskId, executionId)
    return raw(`{"task":{"unused":null,${task().slice(1)},"findings":[{"findingId":${findingId},"taskId":${executionId},"ip":"192.0.2.2","alive":1,"identifyStatus":"identified","suggestName":"fixture-host","credentialRef":"${secret}"}]}`, 'contents')
  },
  [op.probe]: () => text({ ip: single.ranges, reachable: true }),
  [op.identify]: () => text({ ip: single.ranges, suggestName: 'fixture-host', vendor: 'fixture-vendor' }),
}

function fixture({ overrides = {}, authorize = true } = {}) {
  const calls = [], checkpoints = [], scopes = []
  let fingerprint = 'fixed-connection'
  const soc = Object.assign(async (source, operation, args, signal, expected) => {
    calls.push([operation, args]); assert.ok(!signal.aborted)
    assert.equal(source, 'ai-soc-master'); assert.equal(expected, fingerprint)
    assert.ok(answers[operation], `unexpected operation ${operation}`)
    return (overrides[operation] ?? answers[operation])(args)
  }, { fingerprint: () => fingerprint })
  if (authorize) soc.authorizeAssetDiscovery = async scope => { scopes.push(scope) }
  const workflow = create(soc)
  async function prepare(input, signal = new AbortController().signal) {
    const shared = await workflow.prepare(input, config, signal)
    return { runId: input === single ? singleRunId : runId, nodeId: 'root', signal, shared, call: fn => fn(),
      progress(value) { checkpoints.push({ nodeId: this.nodeId, ...value }) } }
  }
  async function run(input) {
    const context = await prepare(input)
    const c = workflow.components
    let value = c.route(input, config, context)
    const steps = value.branch === 'single' ? ['probe', 'identify'] : ['plan', 'verify', 'start', 'observe']
    for (const step of steps) value = await c[step](value, config, { ...context, nodeId: `root/${step}` })
    const result = { ...c.result(value), run_id: context.runId }
    const artifact = workflow.artifacts(result, context)[0]
    return { result, artifact, body: JSON.parse(artifact.body) }
  }
  return { workflow, calls, checkpoints, scopes, prepare, run, changeTarget: () => { fingerprint = 'changed-connection' } }
}

const sample = process.argv.includes('--sample')
if (sample) {
  const { artifact } = await fixture().run(range)
  const { artifact: one } = await fixture().run(single)
  process.stdout.write(JSON.stringify({ range: { ok: true, result: { filename: artifact.filename, contentType: artifact.contentType, body: artifact.body } },
    single: { ok: true, result: { filename: one.filename, contentType: one.contentType, body: one.body } } }, null, 2) + '\n')
} else {
  test('缺少 SOC 目标范围授权校验、越界排除与空范围在派发前失败', async () => {
    const blocked = fixture({ authorize: false })
    await assert.rejects(blocked.run(single), /SOC 目标范围授权校验；未派发请求/)
    assert.equal(blocked.calls.length, 0)
    const f = fixture()
    for (const input of [{ ranges: '192.0.2.1/30' }, { ranges: '192.0.2.2-192.0.2.1' },
      { ...range, excluded_ranges: '192.0.2.12' }, { ...single, excluded_ranges: single.ranges }, { ranges: '' }]) {
      await assert.rejects(f.run(input))
    }
    assert.equal(f.calls.length, 0); assert.equal(f.scopes.length, 0)
  })

  test('单 IP 保持 hybrid 连通性再识别；无 SOC 任务号', async () => {
    const f = fixture(); const { body } = await f.run(single)
    assert.deepEqual(f.calls, [[op.probe, { ip: single.ranges, mode: 'hybrid' }], [op.identify, { ip: single.ranges }]])
    assert.equal(body.excluded_ranges, ''); assert.equal(body.taskId, undefined); assert.equal(body.previewTaskId, undefined)
    assert.deepEqual(Object.keys(body.facts), ['ip', 'connectivity', 'identification'])
    assert.equal(body.completion.complete, true)
  })

  test('CIDR 与排除贯穿准备、scope、执行与终态，19 位 ID 从原文无损读取', async () => {
    const f = fixture(); const { body, artifact } = await f.run(range)
    assert.deepEqual(f.scopes, [range]); assert.equal(body.schema_version, 'asset-discovery/v1'); assert.equal(body.run_id, runId)
    assert.equal(body.autoAdopt, false); assert.equal(body.previewTaskId, previewId); assert.equal(body.taskId, executionId)
    assert.deepEqual(f.calls.map(([name]) => name), [op.plan, op.scope, op.start, op.task, op.scope])
    assert.deepEqual(f.calls[0][1], scope)
    assert.equal(body.facts.task.id, executionId); assert.equal(body.facts.findings[0].findingId, findingId)
    assert.equal(JSON.parse(body.facts.task.coverageJson).previewTaskId, previewId)
    assert.equal(body.facts.task.doneCount, 3)
    assert.equal(body.completion.complete, true)
    assert.ok(!artifact.body.includes(secret)); assert.ok(!artifact.body.includes(previewHash))
    assert.ok(!JSON.stringify(f.checkpoints).includes(previewHash))
    assert.deepEqual(f.checkpoints.map(({ result }) => result.stage), ['prepare-intent', 'prepared', 'scope', 'start-intent', 'started', 'terminal'])
  })

  test('预览与执行任务号保留任意长度，包括超出 Number 范围的源数字', async () => {
    const longPreviewId = '1234567890'.repeat(36)
    const longExecutionId = '9876543210'.repeat(26)
    const overrides = Object.fromEntries([op.plan, op.scope, op.start, op.task].map(operation => [operation, args => {
      const originalArgs = args.taskId ? { ...args, taskId: args.taskId === longPreviewId ? previewId : executionId } : args
      const reply = answers[operation](originalArgs)
      const item = (reply.contents ?? reply.content)[0]
      item.text = item.text.replaceAll(previewId, longPreviewId).replaceAll(executionId, JSON.stringify(longExecutionId))
      return reply
    }]))
    const f = fixture({ overrides })
    const { body } = await f.run(range)
    assert.deepEqual(f.calls.map(([, args]) => args.taskId), [undefined, longPreviewId, longPreviewId, longExecutionId, longPreviewId])
    assert.equal(body.previewTaskId, longPreviewId)
    assert.equal(body.taskId, longExecutionId)
    assert.equal(body.facts.task.id, longExecutionId)
    assert.equal(JSON.parse(body.facts.task.coverageJson).previewTaskId, longPreviewId)
    assert.equal(body.completion.complete, true)
  })

  test('起止范围接受明确端点；错误 scope 不启动', async () => {
    const f = fixture({ overrides: { [op.plan]: () => text({ taskId: previewId, stage: 'preview', previewHash, ...scope,
      includedRanges: '192.0.2.0-192.0.2.3' }) } })
    const { body } = await f.run({ ranges: '192.0.2.0 至 192.0.2.3', excluded_ranges: range.excluded_ranges })
    assert.equal(body.ranges, '192.0.2.0-192.0.2.3'); assert.deepEqual(f.calls.map(([name]) => name), [op.plan, op.scope])
    assert.equal(body.completion.code, 'scope_mismatch')
  })

  test('看似成功的空正文、缺少业务码或已舍入 ID 不形成可用产物', async () => {
    const empty = fixture({ overrides: { [op.probe]: () => text({}) } })
    const unmarked = fixture({ overrides: { [op.probe]: () => ({ content: [{ text: '{"ip":"192.0.2.2"}' }] }) } })
    for (const f of [empty, unmarked]) {
      assert.equal((await f.run(single)).body.completion.code, 'acceptance_unknown')
      assert.deepEqual(f.calls.map(([name]) => name), [op.probe])
    }
    const rounded = fixture({ overrides: { [op.plan]: () => ({ code: 200, data: { ...scope, taskId: Number(previewId), stage: 'preview', previewHash } }) } })
    const { body } = await rounded.run(range)
    assert.equal(body.completion.code, 'acceptance_unknown'); assert.equal(body.previewTaskId, undefined)
    assert.deepEqual(rounded.calls.map(([name]) => name), [op.plan])
  })

  test('SOC 明确拒绝准备，不当作未知，不执行后续', async () => {
    const f = fixture({ overrides: { [op.plan]: () => ({ content: [{ text: '{"code":403,"message":"fixture"}' }] }) } })
    assert.equal((await f.run(range)).body.completion.code, 'soc_rejected')
    assert.deepEqual(f.calls.map(([name]) => name), [op.plan])
  })

  test('受理未知只查原预览一次；没有关联不能用另一任务号或重发', async () => {
    const f = fixture({ overrides: { [op.start]: () => { throw Object.assign(new Error('fixture'), { name: 'TimeoutError' }) },
      [op.task]: args => { assert.equal(args.taskId, previewId); return text({ task: { id: previewId, status: 'preview' } }) } } })
    const { body } = await f.run(range)
    assert.equal(body.completion.code, 'acceptance_unknown'); assert.equal(body.taskId, undefined)
    assert.equal(body.facts.findings, null)
    assert.deepEqual(f.calls.map(([name]) => name), [op.plan, op.scope, op.start, op.task])
  })

  test('未知 start 只能凭原预览查询中可核对的同一 ID 关联恢复', async () => {
    const f = fixture({ overrides: { [op.start]: () => { throw new Error('fixture transport lost') },
      [op.task]: args => { assert.equal(args.taskId, previewId); return raw(`{"task":${task({ id: previewId })},"findings":[]}`) } } })
    const { body } = await f.run(range)
    assert.equal(body.taskId, previewId); assert.equal(body.completion.status, 'completed')
    assert.ok(f.checkpoints.some(item => item.result.stage === 'recovered'))
    assert.equal(f.calls.filter(([name]) => name === op.start).length, 1)
  })

  test('同一 Run 的预览材料消费一次；断点无该材料不可重发', async () => {
    const f = fixture(); const c = f.workflow.components; const ctx = await f.prepare(range)
    const verified = await c.verify(await c.plan(c.route(range, config, ctx), config, ctx), config, ctx)
    const stoppedContext = { ...ctx, shared: structuredClone(ctx.shared) }
    assert.equal((await c.start(verified, config, stoppedContext)).code, 'scope_unavailable')
    assert.equal((await c.start(verified, config, ctx)).taskId, executionId)
    assert.equal((await c.start(verified, config, ctx)).code, 'scope_unavailable')
    assert.equal(f.calls.filter(([name]) => name === op.start).length, 1)
  })

  test('目标变更及回执 IP 不符不能推进；不会向新目标派发', async () => {
    const f = fixture(); const ctx = await f.prepare(single); f.changeTarget()
    const c = f.workflow.components
    assert.equal((await c.probe(c.route(single, config, ctx), config, ctx)).code, 'not_sent')
    assert.equal(f.calls.length, 0)
    const other = fixture({ overrides: { [op.probe]: () => text({ ip: '192.0.2.3', reachable: true }) } })
    const { body } = await other.run(single)
    assert.equal(body.completion.code, 'target_mismatch'); assert.deepEqual(other.calls.map(([name]) => name), [op.probe])
  })

  test('错误执行 ID 或被排除的 finding 不外推任何候选', async () => {
    const wrongId = fixture({ overrides: { [op.task]: () => raw(`{"task":${task({ id: previewId })},"findings":[]}`) } })
    assert.equal((await wrongId.run(range)).body.completion.code, 'task_mismatch')
    const excluded = fixture({ overrides: { [op.task]: () => raw(`{"task":${task()},"findings":[{"findingId":${findingId},"ip":"192.0.2.1"}]}`) } })
    const { body } = await excluded.run(range)
    assert.equal(body.completion.code, 'finding_mismatch'); assert.equal(body.facts.findings, null)
  })

  test('已核对但不完整或失败的原任务明确留下缺口', async () => {
    const f = fixture({ overrides: { [op.task]: () => raw(`{"task":${task({ counts: '{"total":3}' })}}`) } })
    const { body } = await f.run(range)
    assert.equal(body.completion.status, 'incomplete'); assert.equal(body.completion.complete, false)
    assert.match(body.completion.gap, /doneCount/); assert.equal(body.facts.findings, null)
    const failed = fixture({ overrides: { [op.task]: () => raw(`{"task":${task({ status: 'failed' })},"findings":[]}`) } })
    assert.equal((await failed.run(range)).body.completion.code, 'soc_task_failed')
  })
}
