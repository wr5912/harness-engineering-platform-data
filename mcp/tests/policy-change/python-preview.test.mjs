import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
const program = process.env.HARNESS_PROGRAM_ROOT ?? resolve(root, '../../harness-engineering-platform')
const python = process.env.HEP_LFX_PYTHON

async function runPreview(positionMode) {
  const load = path => import(pathToFileURL(resolve(program, 'packages/host/hep-mcp', path)).href)
  const [{ readCompositions }, { resolveComposition }, { validateCompositionValue }, { createCompositionProviderRegistry }] = await Promise.all([
    load('contracts/composition-catalog.ts'), load('src/composition-version.ts'), load('contracts/composition-contract.ts'), load('src/composition-providers.ts'),
  ])
  const { catalog } = readCompositions(resolve(root, 'mcp/compositions.json'))
  const entry = catalog.compositions.find(item => item.id === 'policy-change')
  const payloadFields = ['enabled', 'action', 'binding_scope', 'direction', 'address_family', 'position_mode', 'match']
  const responses = {
    get_ingest_dispatch_dispatchable_devices: [{ deviceId: 'fixture-device' }],
    get_admin_dispatch_task_policy_configs: [{ value: 'ACL', inputMode: 'PARAMETERS' }],
    get_admin_dispatch_task_input_fields: payloadFields.map(fieldName => ({ fieldName, required: true,
      ...(fieldName === 'position_mode' ? { enumValuesJson: '["FIRST"]' } : {}),
      ...(fieldName === 'direction' ? { enumValuesJson: '["inbound"]' } : {}),
    })),
    preview_admin_dispatch_task: { success: true, renderedCommand: 'fixture-verified-preview' },
  }
  const calls = [], events = []
  const invoke = async (_connection, operation) => {
    assert.ok(Object.hasOwn(responses, operation), `预览不得调用 ${operation}`)
    calls.push(operation)
    return { code: 200, data: responses[operation] }
  }
  invoke.fingerprint = connection => `fixture-${connection}`
  const providers = createCompositionProviderRegistry('policy-preview-offline-fixture')
  providers.register({
    ...entry.published.provider,
    contractVersion: 1,
    ownerId: 'policy-preview-offline-fixture',
    lfxWorkflows: [entry.published.workflow],
    runtime: { lfxAdapter: invoke },
  })
  const { config, workflow, contract } = await resolveComposition(root, entry.published, catalog,
    { providerSnapshot: providers.snapshot }, { published: true })
  const input = validateCompositionValue(contract, 'input', { stop: 'preview', changes: { deviceId: 'fixture-device',
    sourceAddresses: ['192.0.2.2'], destinationAddresses: ['198.51.100.3'], protocol: 'tcp', destinationPort: 443,
    enabled: '1', action: 'permit', bindingScope: 'global', direction: 'inbound', positionMode,
  } })
  const signal = AbortSignal.timeout(40_000)
  const call = fn => fn()
  const shared = await workflow.prepare(input, config, signal, { call })
  const context = { runId: 'run-policy-python-preview', nodeId: 'root', signal, shared, call,
    progress(value) { events.push({ ...value, nodeId: this.nodeId }) },
  }
  return { run: () => workflow.execute(input, config, context), calls, events }
}

test('Python 策略固定版按实时目录核对预览与字段反馈', { skip: !python || !existsSync(python), timeout: 90_000 }, async () => {
  const allowed = await runPreview('FIRST')
  const result = await allowed.run()
  assert.equal(result.stage, 'preview')
  assert.equal(result.proceed, false)
  assert.equal(result.items[0].preview.renderedCommand, 'fixture-verified-preview')

  const disallowed = await runPreview('LAST')
  await assert.rejects(disallowed.run(), /LFX 流程执行失败/)
  assert.equal(disallowed.calls.includes('preview_admin_dispatch_task'), false)
  const feedback = disallowed.events.find(event => event.nodeId === 'root/resolve' && event.parameterIssue)
  assert.deepEqual(feedback.parameterIssue, { schemaVersion: 1, deviceId: 'fixture-device', configKind: 'ACL', operation: 'ADD',
    itemIndex: 0, policyConfigKey: 'ACL', field: 'position_mode', kind: 'enum', inputPath: ['changes', 'positionMode'],
    allowedValues: ['FIRST'],
  })
})
