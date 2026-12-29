import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'

if (!process.env.HARNESS_PROGRAM_ROOT) throw new Error('需要 HARNESS_PROGRAM_ROOT')
const mcp = join(process.env.HARNESS_PROGRAM_ROOT, 'packages/host/hep-mcp')
const { resolveComposition } = await import(pathToFileURL(join(mcp, 'src/composition-version.ts')).href)
const { readCompositions } = await import(pathToFileURL(join(mcp, 'contracts/composition-catalog.ts')).href)
const root = process.env.HARNESS_ASSET_ROOT
const { catalog } = readCompositions(join(root, 'mcp/compositions.json'))
async function run(input, upstream) {
  const id = 'emergency-action'
  const config = { kind: 'workflow', engine: 'lfx', workflow: id, toolName: id, title: id, description: '', connections: { ingest: 'ingest', response: 'response', framework: 'framework' } }
  const { workflow } = await resolveComposition(root, config, catalog, { lfxAdapter: upstream }, { candidate: true })
  const signal = AbortSignal.timeout(120_000), call = fn => fn()
  const shared = await workflow.prepare(input, config, signal, { call })
  let nodeError
  try {
    return await workflow.execute(input, config, { runId: 'acceptance-fixed', nodeId: 'root', signal, shared, call,
      progress(event) { if (event.error) nodeError = event.error } })
  } catch (error) {
    if (nodeError) throw new Error(nodeError, { cause: error })
    throw error
  }
}
function fixture({ failPreview = false } = {}) {
  const calls = []
  const call = async (connection, operation, args) => {
    calls.push({ connection, operation, args })
    const value = operation === 'preview_internal_ingest_dispatch' ? { success: !failPreview, online: !failPreview, renderedCommand: failPreview ? null : 'real preview fixture' }
      : operation === 'get_resp_action_defs' ? [{ actionKey: 'host-lock-screen', enabled: true }, { actionKey: 'block-ip', enabled: true }, { actionKey: 'trigger-scan', enabled: true }]
      : operation === 'get_resp_actions_target_candidates' ? [{ value: 'edr' }]
      : operation === 'get_resp_actions_device_agents' ? [{ agentId: '002', name: 'wishclamAV' }]
      : operation === 'get_admin_ingest_devices_scan_templates' ? [{ value: 'current-template', label: 'Basic Network Scan' }]
      : assert.fail(`未预期调用 ${operation}`)
    return { code: 200, data: value }
  }
  return { calls, call }
}
const writes = f => f.calls.filter(c => /^(create|execute|submit)_/.test(c.operation))

test('应急 EDR 准备分支核对实际 agent；不生成下发或执行调用', async () => {
  const f = fixture(), result = await run({ actionKey: 'host-lock-screen', deviceId: 'edr', agentId: '002', params: {}, stop: 'prepare' }, f.call)
  assert.equal(result.stage, 'prepared'); assert.equal(result.agent.agentId, '002'); assert.equal(writes(f).length, 0)
})
test('扫描使用当前模板；没有只建不启入口时停止，不能执行后取消', async () => {
  const f = fixture(), result = await run({ actionKey: 'trigger-scan', deviceId: 'edr', params: { targets: '192.0.2.1' }, stop: 'create-task' }, f.call)
  assert.equal(result.params.profileId, 'current-template'); assert.equal(result.capabilityGap, 'scan-create-without-start'); assert.equal(writes(f).length, 0)
})
test('应急预览失败不能执行', async () => {
  const f = fixture({ failPreview: true }), result = await run({ actionKey: 'block-ip', deviceId: 'edr', params: { src_ip: '192.0.2.1' }, stop: 'execute' }, f.call)
  assert.equal(result.proceed, false); assert.equal(writes(f).length, 0)
})
test('应急硬冲突不能执行；非扫描动作不能请求仅创建扫描任务', async () => {
  const f = fixture(), result = await run({ actionKey: 'block-ip', deviceId: 'edr', params: { src_ip: '192.0.2.1' }, stop: 'execute' }, async (...args) => args[1] === 'preview_internal_ingest_dispatch'
    ? { code: 200, data: { success: true, online: true, precheck: { status: 'CONFLICT', changeIntroducesHard: true } } }
    : f.call(...args))
  assert.equal(result.proceed, false); assert.equal(writes(f).length, 0)
  await assert.rejects(run({ actionKey: 'block-ip', deviceId: 'edr', params: {}, stop: 'create-task' }, f.call), /仅扫描动作/)
  assert.equal(writes(f).length, 0)
})
test('MCP 业务错误保留上游原因和 traceId', async () => {
  const f = fixture()
  const result = await run({ actionKey: 'block-ip', deviceId: 'edr', params: { src_ip: '192.0.2.1' }, stop: 'preview' },
    async (...args) => args[1] === 'preview_internal_ingest_dispatch'
      ? { isError: true, content: [{ type: 'text', text: JSON.stringify({ code: 500, msg: '系统繁忙', traceId: 'trace-test' }) }] }
      : f.call(...args))
  assert.match(result.message, /500 系统繁忙 traceId=trace-test/)
})
