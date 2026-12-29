import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

// 仅解析本包声明的平台公共依赖。节点使用内存 SOC 替身，不启动平台或 LFX。
const root = process.env.HARNESS_PROGRAM_ROOT
if (!root) throw new Error('请使用 tools/with-env.sh 运行')
const hook = registerHooks({
  resolve(specifier, context, next) {
    if (specifier !== '@harness-platform/security-operations/action-api.ts') return next(specifier, context)
    return { shortCircuit: true, url: pathToFileURL(join(root, 'platform/mcp/security-operations/src/action-api.ts')).href }
  },
})
const { create } = await import('../src/index.ts').finally(() => hook.deregister())
const actionKey = 'host-lock-screen'
const input = { actionKey, deviceId: 'edr-a', agentId: '006', params: { agentOs: 'windows' }, stop: 'preview' }
const config = { connections: { ingest: 'mock-ingest', response: 'mock-response' } }
const context = { runId: 'mock', signal: new AbortController().signal, call: fn => fn(), progress() {} }
function fixture() {
  const calls = []
  const replies = {
    get_resp_action_defs: [{ actionKey, enabled: true, risk: 'medium', inputSchema: {
      required: ['agentId', 'agentOs'], properties: { agentId: { type: 'string' }, agentOs: { enum: ['windows'] } },
    } }, { actionKey: 'block-ip', enabled: true }],
    get_resp_actions_target_candidates: [{ value: 'edr-a', ip: '192.0.2.11' }],
    get_resp_actions_device_agents: [{ deviceId: 'edr-a', agentId: '006', hostname: 'unit-test', os: 'Windows' }],
    preview_internal_ingest_dispatch: { success: true, online: true, precheck: { blocked: false }, renderedCommand: 'preview A' },
    execute_resp_agent_actions: { status: 'accepted' },
    get_resp_agent_actions_executions: [{ requestId: 'r1' }],
  }
  const workflow = create(async (connection, operation, args) => {
    assert.ok(connection.startsWith('mock-'))
    calls.push({ operation, args })
    assert.ok(Object.hasOwn(replies, operation), operation)
    if (replies[operation] instanceof Error) throw replies[operation]
    if (typeof replies[operation] === 'function') return replies[operation](args)
    return { code: 200, data: structuredClone(replies[operation]) }
  })
  const invoke = (name, value) => workflow.components[name](JSON.parse(JSON.stringify(value)), config, context)
  async function run(request) {
    const found = await invoke('discover', request)
    let value = await invoke('parameters', found)
    if (value.proceed) value = await invoke('preview', value)
    if (value.proceed) value = await invoke('observe', await invoke('execute', value))
    return invoke('result', value)
  }
  return { workflow, invoke, run, replies, calls, writes: () => calls.filter(c => c.operation === 'execute_resp_agent_actions') }
}

test('预览复用已核实的外层 agentId，执行仍保持身份与参数分离；顺序、追踪号不影响摘要', async () => {
  const f = fixture()
  assert.ok(f.workflow.inputSchema.properties.expectedPreviewDigest)
  assert.ok(!f.workflow.inputSchema.required.includes('expectedPreviewDigest'))
  const result = await f.run(input)
  assert.equal(result.stage, 'previewed')
  assert.equal(result.previewReady, true)
  assert.match(result.previewDigest, /^[0-9a-f]{64}$/)
  assert.deepEqual(result.params, input.params)
  assert.deepEqual(f.calls.at(-1).args.body.payload, { agentId: '006', agentOs: 'windows' })
  assert.equal(f.writes().length, 0)
  f.replies.preview_internal_ingest_dispatch = { traceId: 'other', renderedCommand: 'preview A', precheck: { blocked: false }, online: true, success: true }
  const executed = await f.run({ ...input, requestId: 'r1', stop: 'execute', expectedPreviewDigest: result.previewDigest })
  assert.equal(executed.stage, 'observed')
  assert.deepEqual(f.writes().map(c => c.args.body), [{ requestId: 'r1', actionKey, agentId: '006', params: input.params, target: { mode: 'device', value: 'edr-a' } }])
  assert.deepEqual(f.calls.at(-1).args, { requestId: 'r1' })
})

test('错误归属、重复或缺少身份、路由字段注入、参数不合法均在预览前拒绝', async () => {
  for (const [change, message, code] of [
    [(r) => { r.get_resp_actions_device_agents[0].deviceId = 'edr-b' }, /设备不匹配/],
    [(r) => { r.get_resp_actions_device_agents.push({ agentId: '006', hostname: 'other' }) }, /唯一 agentId/],
    [(r, req) => { delete req.agentId; r.get_resp_actions_device_agents = [{ id: '006' }] }, /唯一 agentId/],
    [(r) => { r.get_resp_actions_target_candidates.push({ value: 'edr-a' }) }, /唯一 deviceId/],
    [(r, req) => { req.params.agentId = '006' }, /路由字段/],
    [(r, req) => { req.params.agentOs = 'other' }, /枚举/, 'ACTION_PARAMETER_MISMATCH'],
    [(r) => { r.get_resp_actions_device_agents[0].os = 'Ubuntu' }, /操作系统不匹配/, 'ACTION_PARAMETER_MISMATCH'],
    [(r) => { r.get_resp_action_defs[0].executable = 'BLOCKED' }, /无唯一可用动作/],
  ]) {
    const f = fixture(), req = structuredClone(input)
    change(f.replies, req)
    const pending = f.run({ ...req, stop: 'execute' })
    if (code) {
      const result = await pending
      assert.equal(result.code, code); assert.match(result.message, message)
    } else await assert.rejects(pending, message)
    assert.ok(!f.calls.some(c => /^(preview|execute)_/.test(c.operation)))
  }
})

test('多设备、多终端均停在选择；不自动取第一项', async () => {
  const f = fixture()
  f.replies.get_resp_actions_target_candidates.push({ value: 'edr-b', ip: '192.0.2.11' })
  f.replies.get_resp_actions_device_agents.push({ agentId: '007', hostname: 'another' })
  for (const [deviceId, kind] of [['192.0.2.11', 'device'], ['edr-a', 'agent']]) {
    const result = await f.run({ ...input, deviceId, agentId: undefined, stop: 'execute' })
    assert.equal(result.status, 'NEEDS_SELECTION')
    assert.equal(result.selection.kind, kind)
    assert.equal(result.selection.candidates.length, 2)
  }
  assert.ok(!f.calls.some(c => /^(preview|execute)_/.test(c.operation)))
})

test('目标、参数、动作风险或真实预览变化均要求重新确认，禁止下发', async () => {
  for (const change of [
    (r) => { r.get_resp_actions_device_agents[0].hostname = 'changed' },
    (r) => { r.get_resp_actions_target_candidates[0].ip = '192.0.2.12' },
    (r, req) => { req.params.additional = true },
    (r) => { r.get_resp_action_defs[0].risk = 'high' },
    (r) => { r.preview_internal_ingest_dispatch.renderedCommand = 'preview B' },
    (r) => { r.preview_internal_ingest_dispatch.precheck.blocked = true },
  ]) {
    const f = fixture(), req = structuredClone(input)
    f.replies.get_resp_action_defs[0].inputSchema.properties.additional = { type: 'boolean' }
    const { previewDigest } = await f.run(req)
    change(f.replies, req)
    const output = await f.run({ ...req, stop: 'execute', expectedPreviewDigest: previewDigest })
    assert.equal(output.stage, 'preview-blocked')
    assert.equal(output.code, 'PREVIEW_DIGEST_MISMATCH')
    assert.equal(output.previewReady, false)
    assert.equal(output.proceed, false)
    assert.equal(f.writes().length, 0)
  }
})

test('无摘要直接指令仍需通过在线、冲突及回显目标检查；未满足时零下发', async () => {
  for (const patch of [{ online: false }, { success: false }, { agentId: '007' }, { deviceId: 'edr-b' }, { precheck: { status: 'CONFLICT' } }]) {
    const f = fixture()
    Object.assign(f.replies.preview_internal_ingest_dispatch, patch)
    const result = await f.run({ ...input, stop: 'execute' })
    assert.equal(result.previewReady, false)
    assert.equal(f.writes().length, 0)
  }
})

test('仅有一个终端时可按原直接指令办理；进入执行节点前变更参数被拒绝', async () => {
  const f = fixture()
  const found = await f.invoke('discover', { ...input, agentId: undefined, stop: 'execute' })
  const prepared = await f.invoke('parameters', found)
  assert.equal(prepared.agentId, '006')
  const checked = await f.invoke('preview', prepared)
  await assert.rejects(f.invoke('execute', { ...checked, params: { extra: true } }), /执行输入与已核实的预览不一致/)
  await assert.rejects(f.invoke('execute', { ...checked, execution: { ...checked.execution, params: {} } }), /执行输入与已核实的预览不一致/)
  assert.equal(f.writes().length, 0)
  assert.equal((await f.invoke('execute', checked)).stage, 'accepted')
  assert.equal(f.writes().length, 1)
})

test('非 EDR 直接指令兼容原参数，回执未知只查原号不重放', async () => {
  const f = fixture()
  f.replies.execute_resp_agent_actions = new Error('ECONNRESET')
  const result = await f.run({ actionKey: 'block-ip', deviceId: 'edr-a', params: { ip: '192.0.2.1' }, stop: 'execute', requestId: 'r1' })
  assert.equal(result.stage, 'execute-unknown')
  assert.equal(f.writes().length, 1)
  assert.deepEqual(f.writes()[0].args.body.params, { src_ip: '192.0.2.1', rule_name: 'AUTO-BLOCK-192-0-2-1' })
  assert.ok(!('agentId' in f.writes()[0].args.body))
  assert.equal(f.calls.at(-1).operation, 'get_resp_agent_actions_executions')
  assert.deepEqual(f.calls.at(-1).args, { requestId: 'r1' })
  assert.equal(result.executeError, 'ECONNRESET')
  assert.equal(result.executeAccepted, null)
  assert.deepEqual(result.executions, [{ requestId: 'r1' }])
})

const evidence = { checkedAt: '2026-12-22T00:00:00Z', durationMs: 1414, online: true, httpStatus: 200, source: 'http-authenticated-read' }
const execute = { ...input, requestId: 'r1', stop: 'execute' }
const notFound = () => ({ content: [{ type: 'text', text: JSON.stringify({ code: 404, errorCode: 'REQUEST_NOT_FOUND', msg: '未受理过该请求: r1' }) }] })

test('自封网络：仅在线证据采集时间、耗时变化不影响确认，原字段保留且只执行一次', async () => {
  const f = fixture(), preview = f.replies.preview_internal_ingest_dispatch
  const req = { ...input, actionKey: 'host-selfblock-net' }
  f.replies.get_resp_action_defs[0].actionKey = req.actionKey
  preview.onlineEvidence = evidence
  const first = await f.run(req)
  preview.onlineEvidence = { ...evidence, durationMs: 289, checkedAt: '2026-12-22T00:00:17Z' }
  const output = await f.run({ ...req, requestId: 'r1', stop: 'execute', expectedPreviewDigest: first.previewDigest })
  assert.equal(output.stage, 'observed')
  assert.equal(output.previewDigest, first.previewDigest)
  assert.deepEqual(first.preview.onlineEvidence, evidence)
  assert.deepEqual(output.preview.onlineEvidence, preview.onlineEvidence)
  assert.deepEqual(f.writes().map(c => c.args.body), [{ requestId: 'r1', actionKey: req.actionKey, agentId: '006', params: { agentOs: 'windows' }, target: { mode: 'device', value: 'edr-a' } }])
})

function selfBlock() {
  const f = fixture(), req = { ...execute, actionKey: 'host-selfblock-net', params: { agentOs: 'windows' } }
  const action = { actionKey: req.actionKey, enabled: true, inputSchema: {
    type: 'object', required: ['agentId'], properties: { agentId: { type: 'string', pattern: '^[0-9]{3,8}$' } },
  }, execConfig: { osCommandMap: { windows: 'win-test', linux: 'linux-test' } } }
  f.replies.get_resp_action_defs = [action]
  return { ...f, action, req, agent: f.replies.get_resp_actions_device_agents[0] }
}

test('仅声明 agentId 的主机动作：预览保留 agentOs，执行只提交声明参数，回执保留原参数', async () => {
  for (const [os, name] of [['windows', 'Microsoft Windows 7 Ultimate'], ['linux', 'Ubuntu']]) {
    const f = selfBlock(); f.agent.os = name; f.req.params.agentOs = os
    const preview = await f.run({ ...f.req, stop: 'preview' })
    const result = await f.run({ ...f.req, expectedPreviewDigest: preview.previewDigest })
    assert.equal(result.stage, 'observed'); assert.deepEqual(result.params, { agentOs: os })
    assert.deepEqual(f.calls.filter(c => c.operation.startsWith('preview_')).map(c => c.args.body.payload),
      Array(2).fill({ agentId: '006', agentOs: os }))
    assert.deepEqual(f.writes().map(c => c.args.body), [{ requestId: 'r1', actionKey: f.req.actionKey,
      agentId: '006', target: { mode: 'device', value: 'edr-a' } }])
  }
})

test('相同身份合同共用同一请求形态：解除自封和锁屏不传空 params，新增业务字段则保留', async () => {
  for (const key of ['host-unselfblock-net', 'host-lock-screen']) {
    const f = selfBlock()
    f.action.actionKey = f.req.actionKey = key
    if (key === 'host-lock-screen') { delete f.action.execConfig.osCommandMap; f.req.params = {} }
    const first = await f.run({ ...f.req, stop: 'preview' })
    const result = await f.run({ ...f.req, expectedPreviewDigest: first.previewDigest })
    assert.equal(result.stage, 'observed')
    assert.deepEqual(f.writes().map(c => c.args.body), [{ requestId: 'r1', actionKey: key, agentId: '006', target: { mode: 'device', value: 'edr-a' } }])
    assert.equal(result.requestFields, undefined)
  }
  const f = selfBlock()
  f.action.inputSchema.properties.reason = { type: 'string' }
  f.req.params.reason = 'test'
  assert.equal((await f.run(f.req)).stage, 'observed')
  assert.deepEqual(f.writes()[0].args.body.params, { reason: 'test' })
})

test('未知主机参数、缺少定义或 OS 映射、系统不确定或冲突均停在提交前', async () => {
  for (const change of [f => f.req.params.extra = 'x', f => delete f.action.inputSchema, f => delete f.action.execConfig,
    f => delete f.action.execConfig.osCommandMap.windows, f => delete f.req.params.agentOs,
    f => { f.req.agentId = f.agent.agentId = '6' },
    f => f.agent.os = 'other', f => f.agent.os = 'Linux', f => f.agent.agentOs = 'linux']) {
    const f = selfBlock(); change(f)
    const blocked = await f.run(f.req)
    assert.equal(blocked.stage, 'preview-blocked'); assert.match(blocked.message, /未下发/)
    assert.equal((await f.invoke('preview', blocked)).code, 'ACTION_PARAMETER_MISMATCH')
    assert.ok(!f.calls.some(c => /^(preview|execute)_/.test(c.operation)))
  }
  const f = selfBlock(), first = await f.run({ ...f.req, stop: 'preview' })
  f.action.inputSchema.properties.agentOs = { type: 'string' }
  const changed = await f.run({ ...f.req, expectedPreviewDigest: first.previewDigest })
  assert.equal(changed.code, 'PREVIEW_DIGEST_MISMATCH'); assert.equal(f.writes().length, 0)
})

test('真实在线状态、来源、预检中的同名字段、未知证据均继续绑定', async () => {
  for (const patch of [{ online: false }, { httpStatus: 401 }, { source: 'other' }, { reason: 'denied' }, { duration: 0 }, { checkedAt: 0, durationMs: 0, extra: true }, null]) {
    const f = fixture(), preview = f.replies.preview_internal_ingest_dispatch
    preview.onlineEvidence = evidence
    const { previewDigest } = await f.run(input)
    if (patch) preview.onlineEvidence = { ...evidence, ...patch }
    else preview.precheck = { ...preview.precheck, checkedAt: 0, durationMs: 9 }
    const output = await f.run({ ...execute, expectedPreviewDigest: previewDigest })
    assert.equal(output.code, 'PREVIEW_DIGEST_MISMATCH')
    assert.equal(f.writes().length, 0)
  }
})

test('只读、预览和回查仅重试一次瞬时错误，执行、取消、鉴权不重试', async () => {
  for (const key of ['get_resp_action_defs', 'get_resp_actions_target_candidates', 'get_resp_actions_device_agents',
    'preview_internal_ingest_dispatch', 'get_resp_agent_actions_executions']) {
    const f = fixture(), data = f.replies[key]; let attempts = 0
    f.replies[key] = () => { if (!attempts++) throw Error('socket hang up'); return { data } }
    assert.equal((await f.run(execute)).stage, 'observed'); assert.equal(attempts, 2); assert.equal(f.writes().length, 1)
  }
  for (const [message, attempts] of [['ECONNRESET', 2], ['403 denied', 1], ['cancelled socket hang up', 1]]) {
    const f = fixture(); f.replies.preview_internal_ingest_dispatch = Error(message)
    assert.equal((await f.run(execute)).stage, 'preview-blocked')
    assert.equal(f.calls.filter(c => c.operation.startsWith('preview_')).length, attempts); assert.equal(f.writes().length, 0)
  }
})

test('自封网空参数：序列化后只有顶层身份，现场参数拒绝和同号回查归为未受理，不重发', async () => {
  const f = selfBlock(), wire = []
  f.replies.execute_resp_agent_actions = ({ body }) => {
    wire.push(JSON.parse(JSON.stringify(body)))
    // 复现 SOC 现场回执，不以模拟受理代替真实服务验收。
    return { content: [{ type: 'text', text: JSON.stringify({ code: 400, errorCode: 'PARAM_MISSING', msg: '缺少必填参数: agentId' }) }] }
  }
  f.replies.get_resp_agent_actions_executions = notFound
  const first = await f.run({ ...f.req, stop: 'preview' })
  assert.equal(wire.length, 0)
  const result = await f.run({ ...f.req, expectedPreviewDigest: first.previewDigest })
  assert.deepEqual(wire, [{ requestId: 'r1', actionKey: f.req.actionKey, agentId: '006', target: { mode: 'device', value: 'edr-a' } }])
  assert.equal(result.stage, 'execute-rejected'); assert.equal(result.proceed, false)
  assert.equal(result.executeError, '400 缺少必填参数: agentId'); assert.equal(result.executeErrorCode, 'PARAM_MISSING')
  assert.deepEqual(result.requestFields, ['actionKey', 'agentId', 'requestId', 'target'])
  assert.equal(result.executeAccepted, false); assert.equal(result.dispatched, false)
  assert.deepEqual(f.calls.at(-1).args, { requestId: 'r1' })
})

test('仅 400 参数拒绝加原号 404 REQUEST_NOT_FOUND 明确未受理，冲突和孤立 404 保持未知', async () => {
  const refusal = { code: 400, errorCode: 'PARAM_UNKNOWN', msg: '参数未声明' }
  const missing = { code: 400, errorCode: 'PARAM_MISSING', msg: '缺少必填参数: agentId' }
  for (const [failure, lookup, rejected] of [[refusal, notFound, true], [{ ...refusal, code: 500 }, notFound, false],
    [missing, notFound, true], [{ ...missing, accepted: true }, notFound, false], [{ ...missing, requestId: 'r2' }, notFound, false],
    [{ ...missing, data: { executionId: 'e1' } }, notFound, false], [missing, () => ({ code: 404, errorCode: 'OTHER' }), false],
    [missing, () => ({ code: 404, errorCode: 'REQUEST_NOT_FOUND', msg: '未受理过该请求: other' }), false],
    [missing, () => ({ code: 404, errorCode: 'REQUEST_NOT_FOUND' }), false],
    [missing, () => ({ code: 404, errorCode: 'REQUEST_NOT_FOUND', requestId: 'r1' }), true],
    [missing, () => ({ code: 404, errorCode: 'REQUEST_NOT_FOUND', requestId: 'r1', data: { status: 'RUNNING' } }), false],
    [{ ...refusal, requestId: 'r2' }, notFound, false], [Error('socket hang up'), notFound, false],
    [refusal, () => ({ code: 404 }), false], [refusal, () => ({ code: 404, errorCode: 'REQUEST_NOT_FOUND', requestId: 'r2' }), false]]) {
    const f = fixture(); f.replies.execute_resp_agent_actions = failure instanceof Error ? failure : () => ({ structuredContent: failure })
    f.replies.get_resp_agent_actions_executions = lookup
    const result = await f.run(execute)
    assert.equal(result.stage, rejected ? 'execute-rejected' : 'execute-unknown'); assert.equal(result.executeAccepted, rejected ? false : null)
    assert.equal(result.dispatched, rejected ? false : undefined); assert.equal(f.writes().length, 1)
    if (rejected) assert.match(result.message, /未受理、未下发/)
    else if (result.executeErrorCode === 'PARAM_MISSING') assert.equal(result.rejectionVerified, false)
    assert.deepEqual(f.calls.at(-1).args, { requestId: 'r1' })
  }
})

test('执行拒绝和原号查询 404 分开保留；不泄露敏感信息，不换号重试', async () => {
  const f = fixture()
  f.replies.execute_resp_agent_actions = () => ({ structuredContent: { code: 422, errorCode: 'INVALID_PARAMS', msg: '参数 agentOs 不符，Authorization: Bearer mock-credential' } })
  f.replies.get_resp_agent_actions_executions = notFound
  const result = await f.run(execute)
  assert.equal(result.stage, 'execute-unknown')
  assert.equal(result.executeAccepted, null)
  assert.equal(result.executeErrorCode, 'INVALID_PARAMS')
  assert.match(result.executeError, /^422 参数 agentOs 不符/)
  assert.equal(result.observeErrorCode, 'REQUEST_NOT_FOUND')
  assert.match(result.observeError, /^404 未受理过该请求/)
  assert.equal(result.message, result.executeError)
  assert.doesNotMatch(JSON.stringify(result), /mock-credential/)
  assert.equal(f.writes().length, 1)
  assert.deepEqual(f.calls.at(-1).args, { requestId: 'r1' })
})

test('审批中回执不因台账未找到或接口异常丢失或误报执行成功', async () => {
  for (const observation of [notFound, new Error('read failed password=mock-secret'), [], [{ requestId: 'other' }], [{ requestId: 'r1', actionKey: 'other' }], [{ requestId: 'r1' }, { requestId: 'r1' }]]) {
    const f = fixture()
    const receipt = { status: 'AWAITING_APPROVAL', requestId: 'r1', executionId: 'task-1' }
    f.replies.execute_resp_agent_actions = receipt
    f.replies.get_resp_agent_actions_executions = observation
    const result = await f.run(execute)
    assert.equal(result.stage, 'observe-unknown')
    assert.equal(result.executeAccepted, true)
    assert.deepEqual(result.receipt, receipt)
    assert.equal(result.executeError, undefined)
    assert.ok(result.observeError)
    assert.doesNotMatch(JSON.stringify(result), /mock-secret/)
    assert.equal(f.writes().length, 1)
  }
})

test('空回执、明确拒绝和原号不一致均不算受理；可独立保留后续同号台账', async () => {
  for (const receipt of [{}, null, { accepted: false, message: '未批准' }, { status: 'REJECTED' }, { requestId: 'r2', status: 'accepted' }, { actionKey: 'other', status: 'accepted' }]) {
    const f = fixture()
    f.replies.execute_resp_agent_actions = receipt
    f.replies.get_resp_agent_actions_executions = { requestId: 'r1', actionKey, status: 'RUNNING' }
    const result = await f.run(execute)
    assert.equal(result.stage, 'execute-unknown')
    assert.equal(result.executeAccepted, null)
    assert.ok(result.executeError)
    assert.equal(result.executions.requestId, 'r1')
    assert.equal(result.observeError, undefined)
    assert.equal(f.writes().length, 1)
  }
})

test('默认业务号不复用运行号且同一运行稳定；传输错误只查询，不重放', async () => {
  const ids = []
  for (const message of ['ETIMEDOUT token=mock-secret', 'ECONNRESET https://mock:mock-secret@example.test/']) {
    const f = fixture()
    f.replies.execute_resp_agent_actions = new Error(message)
    f.replies.get_resp_agent_actions_executions = new Error('query failed Cookie: mock-secret')
    const result = await f.run({ ...input, stop: 'execute' })
    const id = result.requestId
    ids.push(id)
    assert.match(id, /^emergency:[0-9a-f]{48}$/)
    assert.equal(result.stage, 'execute-unknown')
    assert.match(result.executeError, /ETIMEDOUT|ECONNRESET/)
    assert.match(result.observeError, /^query failed/)
    assert.doesNotMatch(JSON.stringify(result), /mock-secret/)
    assert.equal(f.writes().length, 1)
    assert.equal(f.writes()[0].args.body.requestId, id)
    assert.deepEqual(f.calls.at(-1).args, { requestId: id })
  }
  assert.equal(ids[0], ids[1])
})

test('HTTP 成功但业务拒绝时保留错误码；已受理回执与台账均不带敏感字段内容', async () => {
  const denied = fixture()
  denied.replies.execute_resp_agent_actions = { accepted: false, errorCode: 'UNAUTHORIZED', message: '执行无权限，API-Key: mock-secret' }
  denied.replies.get_resp_agent_actions_executions = notFound
  const result = await denied.run(execute)
  assert.equal(result.executeErrorCode, 'UNAUTHORIZED')
  assert.equal(result.observeErrorCode, 'REQUEST_NOT_FOUND')
  assert.match(result.executeError, /执行无权限/)
  assert.doesNotMatch(JSON.stringify(result), /mock-secret/)
  const f = fixture()
  f.replies.execute_resp_agent_actions = { executionId: 'e1', requestId: 'r1', headers: { Authorization: 'mock-secret' } }
  f.replies.get_resp_agent_actions_executions = { rows: [{ requestId: 'r1', executionId: 'e1', status: 'FAILED', metadata: { access_token: 'mock-secret', errorMessage: '拒绝 Bearer mock-secret' } }] }
  const output = await f.run(execute)
  assert.equal(output.stage, 'observed')
  assert.equal(output.executeAccepted, true)
  assert.equal(output.receipt.executionId, 'e1')
  assert.equal(output.executions.rows[0].status, 'FAILED')
  assert.doesNotMatch(JSON.stringify(output), /mock-secret/)
})
