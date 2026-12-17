import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const program = process.env.HARNESS_PROGRAM_ROOT ?? fileURLToPath(new URL('../../../../../harness-engineering-platform', import.meta.url))
const host = path => import(pathToFileURL(join(program, 'packages/host/hep-mcp', path)).href)
const [{ readCompositions }, { resolveComposition }, { createCompositionProviderRegistry }] = await Promise.all([
  host('contracts/composition-catalog.ts'), host('src/composition-version.ts'), host('src/composition-providers.ts'),
])
const { catalog } = readCompositions(join(root, 'mcp/compositions.json'))
const { published } = catalog.compositions.find(item => item.id === 'emergency-action')

function fixture(targets) {
  const calls = []
  const responses = {
    get_resp_action_defs: [{ actionKey: 'fixture-readiness', name: '离线检查' }],
    get_resp_actions_target_candidates: targets,
    preview_internal_ingest_dispatch: { success: true, online: true, precheck: { blocked: false } },
  }
  const adapter = Object.assign(async (connection, operation, _args, signal, fingerprint) => {
    signal.throwIfAborted()
    assert.equal(fingerprint, connection)
    calls.push(operation)
    assert.ok(Object.hasOwn(responses, operation), '仅允许夹具中的目录查询和预检')
    return { code: 200, data: responses[operation] }
  }, { fingerprint: connection => connection })
  return { adapter, calls }
}

async function run({ adapter }, stop) {
  const providers = createCompositionProviderRegistry('emergency-preview-offline-fixture')
  providers.register({
    ...published.provider,
    contractVersion: 1,
    ownerId: 'emergency-preview-offline-fixture',
    lfxWorkflows: [published.workflow],
    runtime: { lfxAdapter: adapter },
  })
  const { config, workflow } = await resolveComposition(root, published, catalog,
    { providerSnapshot: providers.snapshot }, { published: true })
  const input = { actionKey: 'fixture-readiness', deviceId: 'fixture-device', params: {}, stop }
  const signal = AbortSignal.timeout(30_000)
  const context = { runId: 'run-' + randomUUID(), nodeId: 'root', sessionScoped: true, signal, call: fn => fn(), progress() {} }
  context.shared = await workflow.prepare(input, config, signal, context)
  return workflow.execute(input, config, context)
}

test('准备阶段要求唯一执行点，多个候选时停止在选择', { timeout: 45_000 }, async () => {
  const f = fixture([{ deviceId: 'fixture-a', hostname: 'fixture-device' }, { deviceId: 'fixture-b', hostname: 'fixture-device' }])
  const result = await run(f, 'prepare')
  assert.equal(result.stage, 'awaiting-device-selection')
  assert.equal(result.proceed, false)
  assert.equal(result.selection.candidates.length, 2)
  assert.deepEqual(f.calls.sort(), ['get_resp_action_defs', 'get_resp_actions_target_candidates'])
})

test('预检通过也不会执行未经登记的操作', { timeout: 45_000 }, async () => {
  const targets = [{ deviceId: 'fixture-device' }]
  for (const [stop, expectedStage] of [['preview', 'previewed'], ['execute', 'blocked']]) {
    const f = fixture(targets)
    const result = await run(f, stop)
    assert.equal(result.stage, expectedStage)
    assert.equal(result.proceed, false)
    assert.deepEqual(f.calls.sort(), ['get_resp_action_defs', 'get_resp_actions_target_candidates', 'preview_internal_ingest_dispatch'])
  }
})
