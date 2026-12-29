import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// 只映射平台公开的 SOC 辅助模块，不启动执行器或 LFX。
const hooks = registerHooks({ resolve(name, context, next) {
  if (name !== '@harness-platform/security-operations/action-api.ts') return next(name, context)
  return { shortCircuit: true, url: pathToFileURL(join(process.env.HARNESS_PROGRAM_ROOT, 'platform/mcp/security-operations/src/action-api.ts')).href }
} })
const { create } = await import('../src/index.ts').finally(() => hooks.deregister())
const json = file => JSON.parse(readFileSync(new URL(file, import.meta.url), 'utf8'))
const { draft, published } = json('../composition.json')
const config = draft ?? published
const flow = json('../flow.json')
const incidentId = 'INC-20260101-000001', judgementId = 'JDG-1', runId = 'run-1'
const advice = [{ action: '核对主机', target: { ip: '192.0.2.7' } }]
const recommendations = [{ actionKey: 'example', executable: 'BLOCKED', blockedReason: '未核实' }]
const operations = ['get_correlate_incident_by_incident_id', 'get_correlate_incident_judgements', 'get_resp_actions_recommend']

async function check(state, count, { event = {}, input = {}, history, fast, actions = advice, rec = recommendations, cancel } = {}) {
  const route = fast ? 'fast_classification' : 'five_source'
  const validationStatus = fast ? 'not_applicable_fast_classification' : 'passed'
  const row = { incidentId, latestJudgementId: judgementId, judgeStatus: 'DONE', judgeEvidenceVersion: 7,
    judgeBasedEvidenceVersion: 7, judgeVerdict: 'TRUE_POSITIVE', judgeValidationStatus: validationStatus, ...event }
  const record = { incidentId, judgementId, runId, route, validationStatus, verdict: 'TRUE_POSITIVE', status: 'DONE', basedOnEvidenceVersion: 7,
    resultJson: JSON.stringify({ incident_id: incidentId, judgement_id: judgementId, run_id: runId, route, status: 'completed',
      validation: { status: validationStatus }, result: { verdict: '真实告警', recommended_actions: actions, evidence: '不应回传' } }) }
  const replies = [row, history ? history(record) : [record], rec]
  const calls = [], controller = new AbortController()
  const workflow = create(async (connection, operation, args, signal) => {
    calls.push([connection, operation, args])
    if (calls.length === cancel) controller.abort()
    signal.throwIfAborted()
    const data = replies[calls.length - 1]
    if (data instanceof Error) throw data
    return { code: 200, data }
  })
  const request = { incidentId, ...input }
  const ctx = { signal: controller.signal, call: fn => fn(), shared: workflow.prepare(request, config) }
  const { incident, judgement, recommend } = workflow.components
  try {
    const basis = await judgement(await incident(request, config, ctx), config, ctx)
    const result = basis.state === 'ready' ? await recommend(basis, config, ctx) : basis
    assert.equal(result.state, state)
    if (state !== 'ready') assert.deepEqual(result.capabilities, { status: 'not_requested', actions: [] })
    return result
  } finally {
    // 在组件的异常捕获范围外核对所有调用，额外请求、写入、参数漂移均失败。
    assert.deepEqual(calls, operations.slice(0, count).map((op, i) => [i === 2 ? 'ai-soc-response' : 'ai-soc-correlate', op, { incidentId }]))
  }
}

test('只读编排与原生节点：仅 ready 查询推荐，其他状态直接输出', () => {
  assert.equal(config.readonly, true)
  assert.equal(config.engine, 'lfx')
  assert.equal(flow.metadata.hep.typescript, 'src/index.ts')
  const { nodes, edges } = flow.data
  assert.deepEqual(nodes.filter(n => n.data.node.is_output).map(n => n.id).sort(), ['recommend', 'result'])
  const code = id => nodes.find(n => n.id === id).data.node.template.code.value
  for (const id of ['incident', 'judgement', 'recommend']) assert.ok(code(id).includes(`component("${id}"`))
  assert.match(code('ready'), /"stop" if .*== "ready" else "query"/)
  assert.deepEqual(edges.map(e => `${e.source}:${e.source === 'ready' ? e.data.sourceHandle.name : ''}>${e.target}`).sort(),
    ['input:>incident', 'incident:>judgement', 'judgement:>ready', 'ready:query>recommend', 'ready:stop>result'].sort())
})

test('按事件引用唯一正式记录，不按列表首项；保留阻断原因，不返回取证正文', async () => {
  const result = await check('ready', 3, { input: { expectedJudgementId: judgementId, expectedEvidenceVersion: 7 },
    history: r => [{ ...r, judgementId: 'old' }, r] })
  assert.equal(result.judgementId, judgementId)
  assert.deepEqual(result.recommended_actions, advice)
  assert.deepEqual(result.capabilities, { status: 'success', actions: recommendations })
  assert.ok(!JSON.stringify(result).includes('不应回传'))
})

test('同一正式记录中个别建议缺少结构化对象时，保留原文和编号，不推断执行对象或阻断其他建议', async () => {
  const actions = [{ action: '现场设备恢复' }, { action: '人工评估', target: {} }, ...advice]
  const result = await check('ready', 3, { actions })
  assert.deepEqual(result.recommended_actions, actions)
  denied(result.hostTargets[0]); assert.deepEqual(result.hostTargets.slice(1), [null, null])
})

test('进行中、失败、过期、未知状态和合并事件均提前停止', async () => {
  for (const [judgeStatus, state] of [['IN_PROGRESS', 'running'], ['FAILED', 'failed'], ['STALE', 'stale'], ['UNKNOWN', 'unavailable']])
    await check(state, 1, { event: { judgeStatus } })
  await check('mismatch', 1, { event: { merged: true } })
})

test('只有无历史且无研判痕迹才是从未研判', async () => {
  const event = { judgeStatus: 'PENDING', latestJudgementId: null, judgeBasedEvidenceVersion: null, judgeVerdict: null }
  await check('never_started', 2, { event, history: () => [] })
  await check('mismatch', 2, { event })
  await check('unavailable', 1, { event: { ...event, judgeLeaseUntil: 1 } })
})

test('快判、无建议和格式异常均不查询推荐', async () => {
  await check('fast', 2, { fast: true, actions: [] })
  await check('empty', 2, { actions: [] })
  await check('unavailable', 2, { actions: [{}] })
  await check('unavailable', 2, { history: r => [{ ...r, resultJson: '{' }] })
})

test('拒绝编号变化、证据漂移、缺失或重复的历史记录', async () => {
  await check('mismatch', 1, { input: { expectedJudgementId: 'other' } })
  await check('mismatch', 1, { input: { expectedEvidenceVersion: 8 } })
  await check('stale', 1, { event: { judgeBasedEvidenceVersion: 6 } })
  for (const history of [() => [], r => [r, r], r => [{ ...r, basedOnEvidenceVersion: 6 }], r => [{ ...r, runId: 'other' }]])
    await check('mismatch', 2, { history })
})

test('推荐失败或数据无效保留正式建议，与成功空列表区分', async () => {
  for (const rec of [new Error('offline'), [{}], {}]) {
    const result = await check('ready', 3, { rec })
    assert.deepEqual(result.recommended_actions, advice)
    assert.equal(result.capabilities.status, 'unavailable')
    assert.ok(result.gaps.length)
  }
  assert.deepEqual((await check('ready', 3, { rec: [] })).capabilities, { status: 'success', actions: [] })
})

test('任一读取取消立即传播，不继续、不重试', async () => {
  for (const cancel of [1, 2, 3]) await assert.rejects(check(null, cancel, { cancel }), { name: 'AbortError' })
})

const deviceId = 'edr-test', agentId = '006', sourceAssetId = 321, ip = '192.0.2.7', mac = '02:00:00:00:00:01'
const host = { actionKey: 'host-lock-screen', executable: 'READY', boundParams: { agentId }, missingParams: [],
  resolvedTarget: { mode: 'device', value: deviceId }, targets: [{ mode: 'device', value: deviceId, assetId: sourceAssetId }],
  agents: [{ deviceId, agentId, ip, hostname: 'terminal' }] }
const ledger = { assetId: 42, ip, hostname: 'display', ips: [{ isPrimary: 1, ip, mac }], wazuhIpConflicts: [] }
const link = { identityStatus: 'LINKED', assetId: '42', revision: 4, observation: { sourceRef: deviceId, ip, hostname: 'terminal', mac } }
const getLedger = 'get_soc_asset_by_asset_id', resolve = 'get_soc_asset_source_identities_resolve'
const ready = { incidentId, state: 'ready', targetIp: ip, affectedAssetId: '42', recommended_actions: advice, gaps: [] }
function fixture(replies, input = ready) {
  const calls = [], controller = new AbortController()
  const cfg = { ...config, connections: { ...config.connections, master: 'ai-soc-master' } }
  const workflow = create(async (connection, operation, args) => {
    calls.push([connection, operation, args])
    const value = replies[operation]
    if (value instanceof Error) throw value
    if (typeof value === 'function') return value(args)
    return { code: 200, data: value }
  })
  const ctx = { signal: controller.signal, call: fn => fn(), shared: workflow.prepare(input, cfg) }
  return { calls, controller, run: () => workflow.components.recommend(input, cfg, ctx) }
}

test('仅绑定 READY 主机取证，同机复用台账和关联，并行查询，原动作顺序与字段不变', async () => {
  const actions = [...recommendations, host, { ...host, actionKey: 'host-selfblock-net', boundParams: { agentId, agentOs: 'windows' } },
    { ...host, executable: 'BLOCKED' }, { ...host, missingParams: ['port'] }, { ...host, boundParams: {} }, { ...host, actionKey: 'block-ip' }]
  const original = structuredClone(actions), { promise, resolve: release } = Promise.withResolvers()
  const f = fixture({ [operations[2]]: actions, [getLedger]: () => promise,
    [resolve]: { ...link, private: '隐藏', observation: { ...link.observation, other: '隐藏' } } })
  const pending = f.run()
  await new Promise(done => setImmediate(done))
  assert.deepEqual(f.calls, [['ai-soc-response', operations[2], { incidentId }], ['ai-soc-master', getLedger, { assetId: 42 }],
    ['ai-soc-master', resolve, { sourceAssetId, externalId: '006' }]])
  release({ code: 200, data: { ...ledger, private: '隐藏' } })
  const r = await pending
  assert.deepEqual(r.capabilities.actions, original)
  assert.deepEqual(r.terminalIdentities, [{ deviceId, agentId, sourceAssetId, ledger: { assetId: 42, ip, hostname: 'display', mac, ipConflict: false }, link }])
})

test('无可绑定推荐不查；多个终端只取一次台账，绑定按设备和 Agent 保留独立冲突', async () => {
  const noMatch = fixture({ [operations[2]]: [{ ...host, executable: 'BLOCKED' }, { ...host, missingParams: ['port'] },
    { ...host, agents: [] }, { ...host, targets: [] }, { ...host, actionKey: 'block-ip' }] })
  assert.deepEqual((await noMatch.run()).terminalIdentities, [])
  assert.equal(noMatch.calls.length, 1)
  const other = { ...host, boundParams: { agentId: '007' }, agents: [{ ...host.agents[0], agentId: '007' }] }
  const f = fixture({ [operations[2]]: [host, other], [getLedger]: ledger,
    [resolve]: ({ externalId }) => ({ data: externalId === agentId ? link : { identityStatus: 'CONFLICT', assetId: '99' } }) })
  const r = await f.run()
  assert.deepEqual(f.calls.map(c => c[1]), [operations[2], getLedger, resolve, resolve])
  assert.deepEqual(r.terminalIdentities.map(x => [x.agentId, x.link.identityStatus, x.link.assetId]), [['006', 'LINKED', '42'], ['007', 'CONFLICT', '99']])
})

test('身份读取失败仅该侧降级，另一侧冲突证据不删，不重试或改变推荐', async () => {
  const conflict = { ...link, assetId: '99', observation: { ...link.observation, ip: '192.0.2.12', mac: '02:00:00:00:00:02' } }
  for (const missing of [getLedger, resolve]) {
    const f = fixture({ [operations[2]]: [host], [getLedger]: { ...ledger, wazuhIpConflicts: ['192.0.2.8'] }, [resolve]: conflict,
      [missing]: Error('HTTP 502 secret') })
    const r = await f.run()
    assert.equal(f.calls.length, 3)
    assert.deepEqual(r.capabilities, { status: 'success', actions: [host] })
    const [e] = r.terminalIdentities
    assert.equal(e[missing === getLedger ? 'ledger' : 'link'], null)
    if (missing === getLedger) assert.deepEqual(e.link, conflict)
    else assert.equal(e.ledger.ipConflict, true)
    assert.ok(!JSON.stringify(r).includes('secret'))
  }
})

test('缺少冲突清单时标为未知；台账主 IP 明确冲突仍保留，缺失的绑定侧为 null', async () => {
  for (const [primaryIp, expected] of [[ip, null], ['192.0.2.99', true]]) {
    const f = fixture({ [operations[2]]: [host], [getLedger]: { ...ledger, wazuhIpConflicts: undefined,
      ips: [{ isPrimary: 1, ip: primaryIp, mac }] }, [resolve]: null })
    const [item] = (await f.run()).terminalIdentities
    assert.equal(item.ledger.ipConflict, expected); assert.equal(item.link, null)
  }
})

test('事件及正式研判只在瞬时故障时重读同一接口一次', async () => {
  for (const step of ['incident', 'judgement']) {
    for (const [message, limit] of [['TimeoutError', 2], ['HTTP 403', 1]]) {
      const calls = [], ctx = { signal: new AbortController().signal, call: fn => fn() }
      const workflow = create(async (_, op) => { calls.push(op); throw Error(message) })
      const r = await workflow.components[step]({ incidentId }, config, ctx)
      assert.deepEqual(calls, Array(limit).fill(operations[step === 'incident' ? 0 : 1]))
      assert.equal(r.state, 'unavailable'); assert.match(r.reason, limit === 2 ? /超时，已重试一次/ : /鉴权/)
    }
  }
})

test('推荐仅重试一次瞬时异常，恢复后不重跑前序或重复补证', async () => {
  for (const error of [Error('timed out'), Error('读取超时'), Error('ETIMEDOUT'), Error('HTTP 502'), { code: 429, msg: 'slow' }]) {
    let tries = 0
    const f = fixture({ [operations[2]]: () => {
      if (tries++) return { data: [host] }
      if (error instanceof Error) throw error
      return error
    }, [getLedger]: ledger, [resolve]: link })
    const r = await f.run()
    assert.equal(r.capabilities.status, 'success'); assert.deepEqual(r.gaps, [])
    assert.deepEqual(f.calls.map(c => c[1]), [operations[2], operations[2], getLedger, resolve])
  }
})

test('超时耗尽、鉴权、结构和未知异常保留分类，不透传原文；取消立即停止', async () => {
  for (const [value, count, reason] of [[Error('timeout secret'), 2, /超时.*重试一次/], [Error('HTTP 503 secret'), 2, /临时服务异常/],
    [Error('HTTP 403 secret 502'), 1, /鉴权/], [() => ({ code: 401, msg: 'timeout secret' }), 1, /鉴权/],
    [new SyntaxError('bad JSON 502 secret'), 1, /结构/], [[{ actionKey: 'bad' }], 1, /结构/], [Error('unknown secret'), 1, /读取失败/]]) {
    const f = fixture({ [operations[2]]: value })
    const r = await f.run()
    assert.equal(f.calls.length, count); assert.equal(r.capabilities.status, 'unavailable')
    assert.match(r.gaps[0], reason); assert.ok(!JSON.stringify(r).includes('secret'))
  }
  const f = fixture({ [operations[2]]: Object.assign(Error('timeout'), { name: 'AbortError' }) })
  await assert.rejects(f.run(), { name: 'AbortError' }); assert.equal(f.calls.length, 1)
  const g = fixture({ [operations[2]]: [host], [getLedger]: () => { g.controller.abort(); throw Error('timeout') } })
  await assert.rejects(g.run(), { name: 'AbortError' }); assert.equal(g.calls.length, 2)
})

const list = 'list_soc_asset', recommend = operations[2]
const lock = (target = { ip }, action = '锁屏') => ({ action, target })
const locks = { ...ready, recommended_actions: [lock()] }
const asset = { ...ledger, source: 'XX3AG', sourceSoftwareId: 'hidden-001', addressIdentity: {
  declaredIp: ip, ledgerPrimaryIps: [ip], state: 'CONSISTENT', ownershipVerified: false, associationKey: 'assetId' } }
const resolved = { status: 'resolved', assetId: 42, ip, source: 'XX3AG' }
const listRow = { id: '42', ip, source: 'XX3AG' }
function denied(value) {
  assert.deepEqual(Object.keys(value).sort(), ['reason', 'status'])
  assert.equal(value.status, 'blocked'); assert.match(value.reason, /\p{Script=Han}/u)
}

test('明确锁屏独立于 SOC 推荐及 READY：只读目标来源，不泄露专用标识', async () => {
  for (const rec of [[], [{ ...host, executable: 'BLOCKED' }], new Error('HTTP 403 secret')]) {
    const f = fixture({ [recommend]: rec, [getLedger]: asset }, locks)
    const r = await f.run()
    assert.deepEqual(r.hostTargets, [resolved])
    assert.deepEqual(f.calls, [['ai-soc-response', recommend, { incidentId }], ['ai-soc-master', getLedger, { assetId: 42 }]])
    assert.equal(r.capabilities.status, rec instanceof Error ? 'unavailable' : 'success')
    assert.doesNotMatch(JSON.stringify(r), /sourceSoftwareId|hidden-001|secret/)
  }
})

test('按原建议顺序返回，复合锁屏、多来源、同轮复用、选项失败互不影响', async () => {
  const next = '192.0.2.8'
  const input = { ...ready, recommended_actions: [lock({ asset_id: '43' }, '保全证据并锁屏'), ...advice,
    lock(), lock({ ip, asset_id: 42 }, 'host-lock-screen'), lock({ asset_id: 44 }), lock({ asset_id: 44 })] }
  const f = fixture({ [recommend]: [], [getLedger]: ({ assetId }) => {
    if (assetId === 44) throw Error('HTTP 502 secret')
    return { data: assetId === 42 ? asset : { assetId, ip: next, source: 'edr_agent' } }
  } }, input)
  const r = await f.run()
  assert.deepEqual(r.hostTargets.slice(0, 4), [{ ...resolved, assetId: 43, ip: next, source: 'edr_agent' }, null, resolved, resolved])
  denied(r.hostTargets[4]); assert.deepEqual(r.hostTargets[4], r.hostTargets[5]); assert.doesNotMatch(JSON.stringify(r), /secret/)
  assert.deepEqual(f.calls.slice(1).map(c => c[2].assetId).sort(), [42, 43, 44])
})

test('只读核查、否定或无关目标不查；SOC 独立锁屏只关联对应受管主机', async () => {
  const input = { ...ready, recommended_actions: ['核查锁屏状态', '取消锁屏', '禁止锁屏', '手工核实', '封禁来源 IP', '检查自封网络'].map(a => lock({ ip }, a)) }
  const none = fixture({ [recommend]: [] }, input)
  assert.deepEqual((await none.run()).hostTargets, Array(6).fill(null)); assert.equal(none.calls.length, 1)
  const other = lock({ ip: '192.0.2.20' }, '人工核查')
  const f = fixture({ [recommend]: [host], [getLedger]: asset, [resolve]: link }, { ...ready, recommended_actions: [other, ...advice] })
  const r = await f.run()
  assert.deepEqual(r.hostTargets, [null, resolved]); assert.deepEqual(f.calls.map(c => c[1]), [recommend, getLedger, resolve])
  assert.equal(r.terminalIdentities[0].ledger.hostname, 'display')
  assert.doesNotMatch(JSON.stringify(r), /sourceSoftwareId|hidden-001/)
})

test('只有 IP 须完整分页，精确命中第二页，同轮复用列表和绑定台账；不按来源 IP 推断', async () => {
  for (const targetIp of [undefined, '192.0.2.99']) {
    const f = fixture({ [recommend]: [host], [resolve]: link, [getLedger]: asset,
      [list]: ({ pageNum }) => ({ code: 200, total: 2, rows: [pageNum === 1 ? { assetId: 33, ip: '192.0.2.70' } : listRow] }) },
      { ...ready, sourceIp: ip, targetIp, recommended_actions: [...advice, lock()] })
    const r = await f.run()
    assert.deepEqual(r.hostTargets, [resolved, resolved])
    assert.deepEqual(f.calls.map(c => c[1]), [recommend, getLedger, resolve, list, list])
    assert.deepEqual(f.calls.slice(-2), [1, 2].map(pageNum => ['ai-soc-master', list, { ip, pageNum, pageSize: 100 }]))
  }
})

test('无事件资产编号，锁屏投影只附必要台账，不覆写原终端身份', async () => {
  const f = fixture({ [recommend]: [host], [resolve]: link, [getLedger]: asset, [list]: { total: 1, records: [listRow] } },
    { ...locks, affectedAssetId: null })
  const r = await f.run()
  assert.deepEqual(r.hostTargets, [{ ...resolved, ledger: { assetId: 42, hostname: 'display', ip, mac, ipConflict: false } }])
  assert.equal(r.terminalIdentities[0].ledger, null)
  assert.doesNotMatch(JSON.stringify(r), /sourceSoftwareId|hidden-001/)
})

test('同 IP 多资产、零匹配、缺页、重复页、总数变化与查询失败一律阻断，不查详情', async () => {
  const first = { total: 2, rows: [listRow] }
  for (const pages of [[{ total: 0, rows: [] }], [{ total: 1, rows: [{ ...listRow, ip: '192.0.2.70' }] }],
    [{ rows: [listRow] }], [{ total: 1, rows: [{ ip }] }], [first, first], [first, { total: 2, rows: [] }],
    [first, { total: 2, rows: [{ ...listRow, id: 43 }] }], [first, { total: 3, rows: [{ id: 43, ip: '192.0.2.76' }] }],
    [first, Error('HTTP 403 secret')]]) {
    const f = fixture({ [recommend]: [], [list]: ({ pageNum }) => {
      const page = pages[pageNum - 1]; if (page instanceof Error) throw page
      return page
    } }, { ...locks, targetIp: undefined })
    const r = await f.run(); denied(r.hostTargets[0]); assert.doesNotMatch(JSON.stringify(r), /secret/)
    assert.deepEqual(f.calls.map(c => c[1]), [recommend, ...pages.map(() => list)])
  }
})

test('冲突、非法 IP、无效编号、详情缺字段、地址矛盾、来源不一致均不推断常规来源', async () => {
  for (const target of [{ ip, asset_id: 66 }, { ip, asset_id: 0 }, { ip: '192.0.2.' }, { ip: '192.0.2.7/32' }]) {
    const f = fixture({ [recommend]: [] }, { ...locks, recommended_actions: [lock(target)] })
    denied((await f.run()).hostTargets[0]); assert.equal(f.calls.length, 1)
  }
  for (const patch of [{ source: undefined }, { source: ' XX3AG' }, { source: '' }, { source: 1 }, { ip: undefined },
    { assetId: undefined }, { assetId: 55 }, { ip: '192.0.2.77' }, { ipConflict: true }, { wazuhIpConflicts: [1] },
    { ips: [{ isPrimary: 1, ip: '192.0.2.8' }] }, { addressIdentity: { state: 'CONFLICT' } },
    { addressIdentity: { declaredIp: '192.0.2.8' } }, { addressIdentity: { ledgerPrimaryIps: [ip, '192.0.2.8'] } }]) {
    const f = fixture({ [recommend]: [], [getLedger]: { ...asset, ...patch } }, locks)
    denied((await f.run()).hostTargets[0]); assert.deepEqual(f.calls.map(c => c[1]), [recommend, getLedger])
  }
  const mismatch = fixture({ [recommend]: [], [list]: { total: 1, rows: [listRow] }, [getLedger]: { ...asset, source: 'manual' } },
    { ...locks, targetIp: undefined })
  assert.match((await mismatch.run()).hostTargets[0].reason, /来源冲突/)
})

test('来源原样传递、不跨轮缓存；补查取消不继续', async () => {
  let source = 'probe'
  const f = fixture({ [recommend]: [], [getLedger]: () => ({ data: { ...asset, source } }) }, locks)
  for (source of ['manual', 'probe', 'other_case', 'xx3ag']) assert.deepEqual((await f.run()).hostTargets, [{ ...resolved, source }])
  assert.equal(f.calls.filter(c => c[1] === getLedger).length, 4)
  const g = fixture({ [recommend]: [], [list]: () => { g.controller.abort(); return { total: 1, rows: [listRow] } } }, { ...locks, targetIp: undefined })
  await assert.rejects(g.run(), { name: 'AbortError' }); assert.deepEqual(g.calls.map(c => c[1]), [recommend, list])
})

test('无 READY 时正式主机动作按原顺序查同一台账；调查、人工与网络对象不触发', async () => {
  const hostActions = ['隔离主机', '解除隔离', '恢复网络连通', '主机重启', '关机', '锁屏', '解锁', '病毒查杀', '强制实名登录',
    '一键关闭', '自封网络', '解除自封网络', '账号冻结', '禁用账户', '主机策略调整', '禁用 USB 外设', '终止进程', '隔离文件', '清理文件', '核实后再重启']
  const other = ['核实可疑进程', '人工排查重启原因', '建议人工隔离', '调查账号禁用情况', '核查自封网络状态', '封禁来源 IP', 'host-block-ip', 'trigger-scan', '漏洞扫描', '保全证据']
  const f = fixture({ [recommend]: [], [getLedger]: asset }, { ...ready,
    recommended_actions: [...hostActions, ...other].map(action => ({ action, target: { ip } })) })
  const r = await f.run()
  assert.deepEqual(r.hostTargets, [...hostActions.map(() => resolved), ...other.map(() => null)])
  assert.deepEqual(r.deviceTargets, []); assert.deepEqual(f.calls.map(c => c[1]), [recommend, getLedger])
})

test('未登记动作名没有推荐也核实结构化目标，纯调查、来源地址和未选网络动作不补查主机', async () => {
  const custom = { action: '新厂商专有能力XYZ', target: { ip } }
  const input = { ...ready, sourceIp: '192.0.2.55', recommended_actions: [custom, { ...custom, target: { ip: '192.0.2.55' } },
    { action: '人工核查目标', target: { ip: '192.0.2.58' } }] }
  const f = fixture({ [recommend]: [], [getLedger]: asset }, input)
  const r = await f.run()
  assert.deepEqual(r.hostTargets, [resolved, null, null]); assert.deepEqual(r.recommended_actions, input.recommended_actions)
  assert.deepEqual(f.calls.map(c => c[1]), [recommend, getLedger])
})

test('不限定 host-* 已知编号；异类独立可选项只补查相符的被管终端，封禁与扫描目标不作执行机', async () => {
  for (const actionKey of ['host-selfblock-net', 'host-unselfblock-net', 'host-vendor-example']) {
    const f = fixture({ [recommend]: [{ ...host, actionKey }], [getLedger]: asset, [resolve]: link }, { ...ready,
      recommended_actions: [...advice, lock({ ip: '192.0.2.45' }, '核查终端'), lock({ ip }, '封禁来源 IP'), lock({ ip }, '执行漏洞扫描')] })
    const r = await f.run()
    assert.deepEqual(r.hostTargets, [resolved, null, null, null]); assert.deepEqual(r.deviceTargets, [null])
    assert.deepEqual(f.calls.map(c => c[1]), [recommend, getLedger, resolve])
  }
})

test('终端封禁和解除仅查询已绑定的终端，绝不按待封禁的来源地址选通道', async () => {
  for (const actionKey of ['host-block-ip', 'host-unblock-ip', 'host-block-ip-port']) {
    const peer = '192.0.2.51', row = { ...host, actionKey, boundParams: { agentId, src_ip: peer } }
    const f = fixture({ [recommend]: [row], [getLedger]: asset, [resolve]: link }, { ...ready, sourceIp: peer,
      recommended_actions: [lock({ ip }, actionKey), lock({ ip: peer }, actionKey)] })
    const r = await f.run()
    assert.deepEqual(r.hostTargets, [resolved, null]); assert.deepEqual(r.deviceTargets, [null])
    assert.deepEqual(f.calls.map(c => c[1]), [recommend, getLedger, resolve])
  }
})

const firewall = { mode: 'device', value: 'fw-id', assetId: 72, ip: '192.0.2.200' }
const fwAsset = { assetId: firewall.assetId, ip: firewall.ip, source: 'manual' }
const firewallTarget = { status: 'resolved', deviceId: firewall.value, ...fwAsset }
const block = { actionKey: 'block-ip', executable: 'READY', name: '封禁来源 IP', execKind: 'DEVICE_DISPATCH',
  boundParams: { src_ip: ip }, targets: [firewall] }
const network = { ...ready, sourceIp: ip, recommended_actions: [{ action: block.name, target: { ip } }] }

test('封禁按唯一选中的执行设备而非被封禁 IP 查询；无关或不适配推荐为 null', async () => {
  const chosen = { ...block, execKind: undefined, targets: [{ ...firewall, value: 'other', assetId: 73 }, firewall],
    resolvedTarget: { mode: 'device', value: firewall.value, assetId: 91 } }
  const ignored = [{ ...block, executable: 'BLOCKED' }, { ...block, execKind: 'HTTP' }, { ...block, targets: [] },
    { ...chosen, resolvedTarget: null }, { ...block, boundParams: { src_ip: '192.0.2.100' } },
    { ...block, name: '解除封禁', actionKey: 'unblock-ip' }, { ...block, enabled: false }]
  const f = fixture({ [recommend]: [...ignored, chosen], [getLedger]: fwAsset }, network)
  const r = await f.run()
  assert.deepEqual(r.hostTargets, [null]); assert.deepEqual(r.deviceTargets, [...ignored.map(() => null), firewallTarget])
  assert.deepEqual(f.calls.slice(1), [['ai-soc-master', getLedger, { assetId: 72 }]])
})

test('建议指向设备本身或探测对端时均按真实执行点查来源，不据此扩充可办动作', async () => {
  const action = 'device-custom'
  for (const [target, boundParams] of [[{ asset_id: 72 }, { portName: 'test' }], [{ ip: firewall.ip }, {}],
    [{ ip, port: 443 }, { sourceIp: firewall.ip, targetIp: ip, port: 443 }]]) {
    const f = fixture({ [recommend]: [{ ...block, actionKey: action, boundParams }], [getLedger]: fwAsset },
      { ...ready, recommended_actions: [{ action, target }] })
    const r = await f.run()
    assert.deepEqual(r.hostTargets, [null]); assert.deepEqual(r.deviceTargets, [firewallTarget])
    assert.deepEqual(f.calls.slice(1), [['ai-soc-master', getLedger, { assetId: 72 }]])
  }
})

test('未登记网络动作按参数绑定执行设备，不把业务参数 IP 当主机来源', async () => {
  const action = 'custom-network-action'
  const f = fixture({ [recommend]: [{ ...block, actionKey: action }], [getLedger]: fwAsset },
    { ...ready, recommended_actions: [{ action, target: { ip } }] })
  const r = await f.run()
  assert.deepEqual(r.hostTargets, [null]); assert.deepEqual(r.deviceTargets, [firewallTarget])
  assert.deepEqual(f.calls.slice(1), [['ai-soc-master', getLedger, { assetId: 72 }]])
})

test('仅有执行点 IP 时精确查列表，不借用事件编号；无定位信息或 IP 冲突仅阻断该项', async () => {
  const targets = [{ mode: 'device', value: 'missing' }, { ...firewall, assetId: undefined }, { ...firewall, ip: '192.0.2.205' }]
  const recs = targets.map(t => ({ ...block, targets: [t] }))
  const f = fixture({ [recommend]: recs, [getLedger]: fwAsset, [list]: { rows: [fwAsset], total: 1 } }, network)
  const r = await f.run()
  denied(r.deviceTargets[0]); assert.deepEqual(r.deviceTargets[1], firewallTarget); denied(r.deviceTargets[2])
  assert.deepEqual(r.hostTargets, [null]); assert.deepEqual(f.calls.filter(c => c[1] === list).map(c => c[2].ip), [firewall.ip])
  assert.deepEqual(f.calls.filter(c => c[1] === getLedger).map(c => c[2].assetId), [72])
})

test('两类来源共享本轮详情；网络执行点不继承主机投影或事件地址', async () => {
  const input = { ...network, affectedAssetId: null, recommended_actions: [...network.recommended_actions,
    { action: '重启', target: { asset_id: 72, ip: firewall.ip } }] }
  const f = fixture({ [recommend]: [block], [getLedger]: fwAsset }, input)
  const r = await f.run()
  assert.equal(r.hostTargets[0], null); assert.equal(r.hostTargets[1].ledger.assetId, 72)
  assert.deepEqual(r.deviceTargets, [firewallTarget]); assert.deepEqual(f.calls.map(c => c[1]), [recommend, getLedger])
})
