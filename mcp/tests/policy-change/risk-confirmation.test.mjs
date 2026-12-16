import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'

const root = resolve(import.meta.dirname, '../../..')
const mcp = resolve(process.env.HARNESS_PROGRAM_ROOT, 'packages/host/hep-mcp')
const { resolveComposition } = await import(`${mcp}/src/composition-version.ts`)
const { readCompositions } = await import(`${mcp}/contracts/composition-catalog.ts`)
const { createMcpHandler } = await import(`${mcp}/src/composition-handler.ts`)
const { createMcpGatewayFetchHandler } = await import(`${mcp}/src/composition-protocol.ts`)
const { createCompositionProviderRegistry } = await import(`${mcp}/src/composition-providers.ts`)
const { compositionInput: validateInput } = await import(`${mcp}/src/executor.ts`)
const { workflowRuns } = await import(`${mcp}/contracts/workflow-runs.ts`)
const requireFromProgram = createRequire(resolve(process.env.HARNESS_PROGRAM_ROOT, 'package.json'))
const { background } = await import(pathToFileURL(requireFromProgram.resolve('@harness-engineering-platform/hep-context/background')).href)
const change = { deviceId: 'fw-test', configKind: 'ACL', operation: 'ADD', payload: { action: 'permit', port: 443 } }
const report = {
  deviceId: change.deviceId, status: 'HAS_OPT', changeIntroducesHard: false,
  baseline: { hash: 'baseline-test', stale: false },
  conflicts: [{ externalId: 'planned:new', earlierExternalId: 'demo-rule', type: 'PARTIAL_OVERLAP', blocksSubmission: false }],
  optimizations: [], positionHints: [], mergeSuggestions: [], unanalyzed: [], policyBehaviors: [],
}
const reason = '系统记录：用户已确认接受本次展示的预检风险并同意提交审批。'
const config = { kind: 'workflow', engine: 'lfx', workflow: 'policy-change', toolName: 'policy_change', title: '策略变更',
  description: '', connections: { ingest: 'ingest' } }
const noSoc = () => assert.fail('读取工具和验证入口不访问 SOC')
const { catalog } = readCompositions(resolve(root, 'mcp/compositions.json'))
const candidate = (selected, adapter) => resolveComposition(root, selected, catalog, { lfxAdapter: adapter }, { candidate: true })
const { workflow: entryWorkflow } = await candidate(config, noSoc)
const extension = { workflows: { 'policy-change': { ...entryWorkflow, execute: noSoc } } }
const compositionInput = input => validateInput(input, config, extension)
const simple = { deviceId: change.deviceId, sourceIp: '192.0.2.1', destinationIp: '192.0.2.2', protocol: 'tcp', destinationPort: 443, enabled: '1', action: 'permit', bindingScope: 'global', direction: 'inbound', positionMode: 'FIRST' }
const aclFields = [
  ...Object.entries({ enabled: ['1', '0'], action: ['permit', 'deny', 'reject'], binding_scope: ['global', 'interface'], direction: ['inbound', 'outbound'], address_family: ['ipv4'], position_mode: ['FIRST', 'BEFORE'] })
    .map(([fieldName, values]) => ({ fieldName, required: true, enumValuesJson: JSON.stringify(values) })),
  { fieldName: 'match', required: true, enumValuesJson: null },
  { fieldName: 'description', required: false, enumValuesJson: null },
]

// PD20261130-0684 的完整变更及随后只读取得的 H3C 字段合同；设备标识替换为夹具，不重放任务。
const h3cChange = { deviceId: change.deviceId, configKind: 'ACL', operation: 'ADD', payload: {
  action: 'permit', address_family: 'ipv4', binding_scope: 'global', enabled: '1',
  match: {
    destination_addresses: [{ kind: 'ip', value: '198.51.100.8' }], destination_negated: false,
    services: [{ destination_ports: [{ kind: 'port', value: 80 }], kind: 'inline', protocol: 'tcp', source_ports: [{ kind: 'any' }] }],
    source_addresses: [{ kind: 'ip', value: '192.0.2.1' }], source_negated: false,
  },
  position_mode: 'LAST', rule_name: 'allow-web-808',
} }
const h3cValues = { deviceId: change.deviceId, sourceIp: '192.0.2.1', destinationIp: '198.51.100.8', protocol: 'tcp', destinationPort: 80,
  action: 'permit', enabled: '1', bindingScope: 'global', ruleName: 'allow-web-808', positionMode: 'LAST' }
const h3cFields = [
  ...Object.entries({ action: ['permit', 'deny'], enabled: ['1', '0'], binding_scope: ['global'], address_family: ['ipv4'], position_mode: ['LAST'] })
    .map(([fieldName, values]) => ({ fieldName, required: fieldName !== 'position_mode', allowEmpty: false, enumValuesJson: JSON.stringify(values) })),
  { fieldName: 'rule_name', required: true, allowEmpty: false, enumValuesJson: null, validationPattern: '^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$' },
  { fieldName: 'match', required: true, allowEmpty: false, enumValuesJson: null },
]

const mcpReceipt = value => ({ content: [{ type: 'text', text: JSON.stringify(value) }] })

function fixture({ risky = true, hard = false, altered = false, noFingerprint = false, previewBlocked = false, previewError, initialStatus = 'DRAFT', fields = [], render = '规则预览', configs = [{ value: 'ACL', inputMode: 'PARAMETERS' }], devices = [{ deviceId: change.deviceId }], controlled = false, missingWorkflow = false, lostApproval = false, approvalBody = { code: 200, success: true }, lostExecute = false, wrongReadbackId = false, changedDraftAtSubmit = false, wrapReceipt = mcpReceipt } = {}) {
  const account = 'svc_mcp_ro', taskNo = 'PDTEST-0123', instanceId = 'workflow-test', approvalId = 'approval-test'
  const runConfig = controlled ? { ...config, options: { autoApproveAndDispatch: true, workflowServiceAccount: account }, connections: { ...config.connections, ...(!missingWorkflow ? { workflow: 'workflow' } : {}) } } : config
  let approvalUsed = false
  let draftReads = 0
  const writes = []
  const calls = []
  const preparation = []
  const progress = []
  const previews = []
  const taskReads = []
  const draft = { task: { id: 123, status: 'DRAFT' }, changes: [change] }
  let status = initialStatus
  const invoke = async (connection, name, args) => {
    calls.push(name)
    assert.equal(connection, /^(get_workflow_|approve_workflow_)/.test(name) ? 'workflow' : 'ingest')
    if (name === 'approve_workflow_task') {
      assert.equal(status, 'PENDING_APPROVAL')
      assert.equal(args.taskId, approvalId)
      writes.push({ name, args })
      if (approvalBody?.success !== false) { status = 'APPROVED'; approvalUsed = true }
      if (lostApproval) throw new Error('审批回执超时')
      return wrapReceipt(approvalBody)
    }
    if (['get_ingest_dispatch_dispatchable_devices', 'get_admin_dispatch_task_policy_configs', 'get_admin_dispatch_task_input_fields'].includes(name)) preparation.push({ name, args })
    if (name === 'preview_admin_dispatch_task') {
      previews.push(args.body)
      if (previewError) return previewError
    }
    if (name === 'get_admin_dispatch_task_by_id' || name === 'precheck_admin_dispatch_task') taskReads.push(args.id)
    if (name === 'get_admin_dispatch_task_by_id' && status === 'DRAFT') draftReads++
    if (/^(create|submit|execute)_/.test(name)) writes.push({ name, args })
    if (name === 'execute_admin_dispatch_task' && lostExecute) {
      status = 'EXECUTING'
      throw new Error('下发回执超时')
    }
    const result = name === 'get_ingest_dispatch_dispatchable_devices' ? devices
      : name === 'get_admin_dispatch_task_policy_configs' ? (typeof configs === 'function' ? configs(args) : configs)
      : name === 'get_admin_dispatch_task_input_fields' ? fields
      : name === 'preview_admin_dispatch_task' ? { success: true, renderedCommand: render, analysisComplete: !previewBlocked,
        submissionDecision: { status: risky ? 'REVIEW_REQUIRED' : 'READY', reviewRequired: risky, blocked: false },
        precheck: report }
      : name === 'create_admin_dispatch_task' ? { id: 123 }
      : name === 'get_admin_dispatch_task_by_id' ? { ...draft,
          ...(changedDraftAtSubmit && draftReads >= 2 ? { changes: [{ ...change, payload: { ...change.payload, port: 8443 } }] } : {}),
          task: { ...draft.task, ...(wrongReadbackId ? { id: 456 } : {}), status, taskNo, workflowInstanceId: status === 'DRAFT' ? null : instanceId,
          approvedAt: ['APPROVED', 'EXECUTING'].includes(status) ? 'approved' : null, executedAt: status === 'EXECUTING' ? 'executing' : null, finishedAt: null }, deviceRuns: [] }
      : name === 'get_dispatch_task_by_workflow_tracking' ? { id: '123', taskNo, workflowInstanceId: instanceId, status, executeAfterApproval: false, autoState: 'NONE', approvedAt: status === 'APPROVED' ? 'approved' : null, executedAt: null }
      : name === 'get_workflow_instance_approval_summary' ? { instanceId, ticketTypeCode: 'POLICY_DISPATCH', initiator: account, status: 'RUNNING', currentNodeId: 'n2', handledNodes: [],
          activeNodes: [{ nodeType: 'approval-task', nodeName: '审批', nodeId: 'n2', status: 'PENDING' }],
          currentNodes: [{ taskId: approvalId, nodeName: '审批', status: 'PENDING', assignee: null, candidatesTruncated: false, candidateUsers: [account] }] }
      : name === 'get_workflow_task_by_task_id' ? { taskId: approvalId, instanceId, nodeId: 'n2', nodeType: 'approval-task', status: approvalUsed ? 'APPROVED' : 'PENDING', assignee: approvalUsed ? account : null, endTime: approvalUsed ? 'approved' : null }
      : name === 'precheck_admin_dispatch_task' ? { reviewRequired: risky, reviewFingerprint: noFingerprint ? '' : 'soc-fingerprint',
        perDevice: [{ ...report, changeIntroducesHard: hard,
          ...(altered ? { baseline: { ...report.baseline, hash: 'changed' } } : {}) }] }
      : name === 'submit_admin_dispatch_task' ? (status = 'PENDING_APPROVAL', {})
      : name === 'execute_admin_dispatch_task' ? (status = 'EXECUTING', {})
      : assert.fail(`未预期调用 ${name}`)
    return wrapReceipt({ code: 200, data: result })
  }
  const selected = candidate(runConfig, invoke)
  return { writes, calls, preparation, previews, taskReads, progress, async storedRun(input, directory) {
    const { workflow, sourceDigest, contractDigest } = await selected
    const version = { implementationDigest: sourceDigest, contractDigest }
    const store = workflowRuns(directory, background)
    const accepted = await store.start({ config: runConfig, input, catalog, version,
      compositionId: 'policy-change', executionId: 'policy-validation-test' }, { ...workflow, responseMode: 'complete' },
    async context => ({ result: await workflow.execute(input, runConfig, context) }),
    preparation => workflow.prepare(input, runConfig, AbortSignal.timeout(60_000), preparation))
    return store.read(accepted.run_id)
  }, async run(input, validate = true) {
    const { workflow } = await selected
    if (validate) input = compositionInput(input)
    const signal = AbortSignal.timeout(60000)
    const call = fn => fn()
    const shared = await workflow.prepare(input, runConfig, signal, { call })
    let nodeError
    try {
      return await workflow.execute(input, runConfig, { signal, shared, runId: 'test-no-soc', nodeId: 'root', call,
        map: (items, fn) => Promise.all(items.map(fn)), progress(event) {
          progress.push({ ...event, node: this.nodeId })
          if (event.error) nodeError = event.error
        } })
    } catch (error) {
      if (nodeError) throw new Error(nodeError, { cause: error })
      throw error
    }
  } }
}
const previewInput = { stop: 'preview', changes: [change] }
const applyInput = { stop: 'apply', changes: [change] }
const draftPreviewInput = { stop: 'preview', taskId: '123' }
const draftApplyInput = { stop: 'apply', taskId: '123' }
const submitted = f => f.writes.filter(x => x.name === 'submit_admin_dispatch_task').map(x => x.args)

const simplePreview = { stop: 'preview', aclAdd: simple }
const simpleApply = { stop: 'apply', aclAdd: simple }
const objectPreview = { stop: 'preview', changes: h3cValues }
const { sourceIp, destinationIp, ...h3cCommonValues } = h3cValues
const addressValues = { ...h3cCommonValues, sourceAddresses: [sourceIp], destinationAddresses: [destinationIp] }
const addressPreview = { stop: 'preview', changes: addressValues }

test('本地 MCP tools/list 公布已发布版本的 changes 地址形式及原完整数组', async t => {
  const isolated = await mkdtemp(resolve(tmpdir(), 'policy-change-discovery-'))
  t.after(() => rm(isolated, { recursive: true, force: true }))
  const source = resolve(root, 'mcp/compositions/policy-change')
  const entry = JSON.parse(await readFile(resolve(source, 'composition.json'), 'utf8'))
  const target = resolve(isolated, 'mcp/compositions/policy-change')
  const versionPath = `versions/${entry.published.flowDigest}`
  await mkdir(resolve(target, versionPath), { recursive: true })
  await cp(resolve(source, versionPath, 'bundle.json'), resolve(target, versionPath, 'bundle.json'))
  await cp(resolve(source, 'composition.json'), resolve(target, 'composition.json'))
  const compositionsFile = resolve(isolated, 'mcp/compositions.json')
  await writeFile(compositionsFile, JSON.stringify({ schema_version: '2.0', compositions: [
    { id: entry.id, path: 'compositions/policy-change/composition.json' },
  ] }))
  const providers = createCompositionProviderRegistry('policy-list-offline-fixture')
  providers.register({
    ...entry.published.provider,
    contractVersion: 1,
    ownerId: 'policy-list-offline-fixture',
    lfxWorkflows: [entry.published.workflow],
    runtime: { lfxAdapter: noSoc },
  })
  const handler = createMcpHandler(isolated, { servers: () => [], extension: { providerSnapshot: providers.snapshot }, compositionsFile })
  const gateway = createMcpGatewayFetchHandler(isolated, (action, ...args) => {
    assert.equal(action, 'compositionTools')
    return handler(action, ...args)
  })
  const response = await gateway(new Request('http://offline.invalid/mcp', { method: 'POST',
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  }))
  assert.equal(response.status, 200)
  const listing = await response.json()
  assert.ok(listing.result, JSON.stringify(listing.error))
  const tool = listing.result.tools.find(tool => tool.name === 'policy_change')
  assert.ok(tool, JSON.stringify(listing.result._meta))
  assert.equal(tool._meta.harness.versionId, entry.publishedVersionId)
  assert.deepEqual(tool.inputSchema, entryWorkflow.inputSchema)
  const [business, full] = tool.inputSchema.properties.changes.oneOf
  assert.equal(business.type, 'object')
  assert.equal(full.type, 'array')
  assert.deepEqual(business.oneOf.map(shape => shape.required), [
    ['sourceAddresses', 'destinationAddresses'], ['sourceIp', 'destinationIp'],
  ])
  for (const key of ['sourceAddresses', 'destinationAddresses']) {
    const schema = business.properties[key]
    assert.equal(schema.type, 'array')
    assert.equal(schema.minItems, 1)
    assert.equal(schema.items.type, 'string')
  }
})

test('入口校验保留 changes 对象、原数组和旧入口，拒绝字符串、混传与无效字段', () => {
  for (const input of [addressPreview, objectPreview, previewInput, simplePreview, draftPreviewInput]) assert.deepEqual(compositionInput(input), input)
  for (const value of [
    { ...objectPreview, changes: JSON.stringify(h3cValues) },
    { stop: 'preview', changes: JSON.stringify([change]) },
    { ...previewInput, changes: [{ ...change, payload: JSON.stringify(change.payload) }] },
    { ...previewInput, changes: [change, h3cValues] },
    { ...previewInput, changes: [] },
    { ...previewInput, changes: Array.from({ length: 51 }, () => change) },
    { ...objectPreview, changes: { ...h3cValues, payload: {} } },
    { ...objectPreview, changes: { ...h3cValues, match: {} } },
    { ...objectPreview, changes: { ...h3cValues, operation: 'DELETE' } },
    { ...objectPreview, changes: { ...h3cValues, destinationPort: '80' } },
    { ...objectPreview, changes: { ...h3cValues, destinationPort: 0 } },
    { ...objectPreview, changes: { ...h3cValues, destinationPort: 80.5 } },
    { ...objectPreview, changes: { ...h3cValues, sourceIp: undefined } },
    { ...objectPreview, changes: { ...h3cValues, enabled: true } },
    { ...objectPreview, changes: { ...h3cValues, positionMode: 'BEFORE' } },
    { ...objectPreview, changes: { ...h3cValues, bindingScope: 'interface' } },
    { ...objectPreview, changes: { ...h3cValues, protocol: 'icmp' } },
    { ...objectPreview, changes: { ...h3cValues, policyConfigKey: '' } },
    { ...objectPreview, aclAdd: simple },
    { ...objectPreview, taskId: '123' },
    { ...simplePreview, aclAdd: JSON.stringify(simple) },
    { ...simplePreview, changes: [change] },
    { ...simplePreview, taskId: '123' },
    { stop: 'preview', taskId: 123 },
    { ...simplePreview, aclAdd: { ...simple, destinationPort: '443' } },
    { ...simplePreview, aclAdd: { ...simple, destinationPort: 65536 } },
    { ...simplePreview, aclAdd: { ...simple, positionMode: 'LAST' } },
    { ...simplePreview, aclAdd: { ...simple, sourcePorts: [123] } },
  ]) assert.throws(() => compositionInput(value), /组合输入无效/, JSON.stringify(value))
})

test('地址数组拒绝混传、未配对、空数组及非法地址，resolve 入口也拒绝', async () => {
  const invalid = [
    { ...addressValues, sourceIp },
    { ...addressValues, destinationIp },
    { ...addressValues, sourceIp, destinationIp },
    { ...addressValues, sourceIp: undefined },
    { ...h3cCommonValues, sourceAddresses: [sourceIp], destinationIp },
    { ...h3cCommonValues, sourceIp, destinationAddresses: [destinationIp] },
    { ...h3cCommonValues, sourceIp },
    { ...h3cCommonValues, destinationIp },
    { ...h3cCommonValues, sourceAddresses: [sourceIp] },
    { ...h3cCommonValues, destinationAddresses: [destinationIp] },
    { ...addressValues, sourceAddresses: [] },
    { ...addressValues, destinationAddresses: [] },
    { ...addressValues, destinationAddresses: destinationIp },
    { ...addressValues, sourceAddresses: null },
    ...[null, 1, {}, '', 'any', '*', '2001:db8::1', '192.0.2.256', '192.0.02.1', ' 192.0.2.1', '192.0.2.1\n',
      '192.0.2.0/', '192.0.2.0/-1', '192.0.2.0/+1', '192.0.2.0/01', '192.0.2.0/33', '192.0.2.0/1.0',
      '192.0.2.0/24/1', '192.0.2.0/24\n', '192.0.2.0/ 24', '192.0.2.0/255.255.255.0']
      .map(value => ({ ...addressValues, sourceAddresses: [sourceIp, value] })),
  ]
  for (const changes of invalid) {
    const input = { stop: 'apply', changes }
    const label = JSON.stringify(changes)
    assert.throws(() => compositionInput(input), /组合输入无效/, label)
    if (!Object.hasOwn(changes, 'sourceIp') || changes.sourceIp !== undefined) {
      await assert.rejects(fixture().run(input, false), /changes[. ]/, label)
    }
  }
  assert.throws(() => compositionInput({ ...simplePreview, aclAdd: { ...simple, sourceAddresses: [sourceIp] } }), /组合输入无效/)
})

test('同一 changes 入口组装 IP/CIDR 四种组合，保留地址、掩码、顺序及全部服务条件', async () => {
  const source = { kind: 'ip', value: sourceIp }
  const destination = { kind: 'ip', value: destinationIp }
  const sourceNetwork = { kind: 'cidr', value: '192.0.2.5/24' } // 保留原字面，不在本地改成网络地址。
  const destinationNetwork = { kind: 'cidr', value: '198.51.100.0/25' }
  const f = fixture({ fields: h3cFields, risky: false, controlled: true })
  for (const [sources, destinations] of [
    [[source], [destination]],
    [[sourceNetwork], [destination]],
    [[source], [destinationNetwork]],
    [[sourceNetwork], [destinationNetwork]],
    [[source, sourceNetwork, { kind: 'cidr', value: '0.0.0.0/0' }], [destinationNetwork, { kind: 'cidr', value: '203.0.113.4/32' }, destination]],
  ]) {
    const resolved = { ...h3cChange, policyConfigKey: 'ACL', payload: { ...h3cChange.payload, match: {
      ...h3cChange.payload.match, source_addresses: sources, destination_addresses: destinations,
    } } }
    const result = await f.run({ ...addressPreview, changes: { ...addressValues,
      sourceAddresses: sources.map(({ value }) => value), destinationAddresses: destinations.map(({ value }) => value),
    } })
    assert.deepEqual(f.previews.at(-1), resolved)
    assert.deepEqual(result.items[0].change, resolved)
    assert.deepEqual(result.requestedChanges, [resolved])
    assert.match(result.dispatchPreviewFingerprint, /^dispatch:[a-f0-9]{64}$/)
  }
  assert.equal(f.previews.length, 5)
  assert.deepEqual(f.writes, [])
})

test('真实工具的文本或结构化封装保留原参数反馈和正常预览', async () => {
  for (const wrapReceipt of [
    value => ({ isError: false, content: [{ type: 'text', text: JSON.stringify(value) }] }),
    value => ({ isError: false, structuredContent: value }),
  ]) {
    const f = fixture({ fields: h3cFields, risky: false, wrapReceipt })
    const invalid = { stop: 'preview', changes: { ...h3cValues, positionMode: 'FIRST' } }
    await assert.rejects(f.run(invalid), /不在当前枚举中：position_mode/u)
    assert.deepEqual(f.progress.find(row => row.parameterIssue)?.parameterIssue.allowedValues, ['LAST'])
    assert.equal(f.calls.length, 3)
    const valid = await f.run(objectPreview)
    assert.equal(valid.items[0].status, 'ready')
    assert.equal(f.calls.length, 7)
    assert.deepEqual(f.writes, [])
  }
})

test('地址数组沿用实时字段校验；合同未公布 match 子项时按 SOC 预检结果停止', async () => {
  const changes = { ...addressValues, sourceAddresses: ['192.0.2.0/24'] }
  const input = { stop: 'apply', changes }
  const liveEnum = fixture({ controlled: true, fields: h3cFields.map(field => field.fieldName === 'action'
    ? { ...field, enumValuesJson: '["deny"]' } : field) })
  await assert.rejects(liveEnum.run(input), /不在当前枚举中：action/)
  assert.deepEqual(liveEnum.previews, [])
  assert.deepEqual(liveEnum.writes, [])

  const rejection = { code: 601, msg: '当前设备不支持该 CIDR 匹配项' }
  for (const previewError of [rejection, mcpReceipt(rejection)]) {
    const upstream = fixture({ controlled: true, fields: h3cFields, previewError })
    const blocked = await upstream.run(input)
    assert.equal(upstream.previews.length, 1)
    assert.deepEqual(upstream.previews[0].payload.match.source_addresses, [{ kind: 'cidr', value: changes.sourceAddresses[0] }])
    assert.equal(blocked.items[0].status, 'blocked')
    assert.match(blocked.items[0].error, /当前设备不支持该 CIDR 匹配项/)
    assert.equal(blocked.dispatchPreviewFingerprint, undefined)
    assert.deepEqual(upstream.writes, [])
  }
})

test('H3C：changes 对象与 PD20261130-0684 完整数组的 SOC 预览请求逐字段等价', async () => {
  const f = fixture({ fields: h3cFields, risky: false, controlled: true })
  const original = await f.run({ stop: 'preview', changes: [h3cChange] })
  const prepared = await f.run(objectPreview)
  assert.equal(f.previews.length, 2)
  assert.deepEqual(f.previews[0], { ...h3cChange, policyConfigKey: 'ACL' })
  assert.deepEqual(f.previews[1], f.previews[0])
  assert.deepEqual(prepared.requestedChanges, [f.previews[0]])
  assert.equal(prepared.dispatchPreviewFingerprint, original.dispatchPreviewFingerprint)
  assert.equal(prepared.aclPreviewFingerprint, undefined)
  assert.deepEqual(f.writes, [])
})

test('OPNsense：changes 对象与 PD20261126-0616 的旧 aclAdd 展开结果逐字段等价', async () => {
  // 取自原 Run 输入；仅替换设备标识，SOC 响应由夹具模拟。
  const aclAdd = { ...simple, sourceIp: '172.16.6.3', destinationIp: '172.16.1.100' }
  const f = fixture({ fields: aclFields, risky: true, controlled: true })
  const original = await f.run({ stop: 'preview', aclAdd })
  const prepared = await f.run({ stop: 'preview', changes: aclAdd })
  assert.equal(f.previews.length, 2)
  assert.equal(f.previews[0].payload.direction, 'inbound')
  assert.equal(f.previews[0].payload.position_mode, 'FIRST')
  assert.deepEqual(f.previews[1], f.previews[0])
  assert.deepEqual(prepared.requestedChanges, original.requestedChanges)
  assert.equal(prepared.dispatchPreviewFingerprint, original.dispatchPreviewFingerprint)
  assert.equal(prepared.riskReview.fingerprint, original.riskReview.fingerprint)
  assert.match(original.aclPreviewFingerprint, /^acl:[a-f0-9]{64}$/)
  assert.equal(prepared.aclPreviewFingerprint, undefined)
  assert.deepEqual(f.writes, [])
})

test('changes 对象按明确所选配置读字段，不从合同默认或唯一枚举填业务值', async () => {
  const configs = [{ value: 'LITERAL', inputMode: 'COMMAND' }, { value: 'policy-profile-a', inputMode: 'PARAMETERS' }]
  const fields = h3cFields.map(field => ({ ...field, ...(field.fieldName === 'position_mode' ? { defaultValue: 'LAST' } : {}) }))
  const f = fixture({ configs, fields, risky: false })
  const { positionMode, ...values } = h3cValues
  const input = { ...objectPreview, changes: { ...values, protocol: 'udp', enabled: '0', action: 'deny', policyConfigKey: 'policy-profile-a' } }
  const result = await f.run(input)
  const lookup = { deviceId: change.deviceId, configKind: 'ACL', operation: 'ADD' }
  assert.deepEqual(f.preparation, [
    { name: 'get_ingest_dispatch_dispatchable_devices', args: { configKind: 'ACL', operation: 'ADD' } },
    { name: 'get_admin_dispatch_task_policy_configs', args: lookup },
    { name: 'get_admin_dispatch_task_input_fields', args: { ...lookup, policyConfigKey: 'policy-profile-a' } },
  ])
  const [resolved] = result.requestedChanges
  assert.equal(resolved.policyConfigKey, 'policy-profile-a')
  assert.equal(resolved.payload.enabled, '0')
  assert.equal(resolved.payload.action, 'deny')
  assert.equal(resolved.payload.match.services[0].protocol, 'udp')
  assert.equal(Object.hasOwn(resolved.payload, 'position_mode'), false)
  assert.equal(Object.hasOwn(resolved.payload, 'direction'), false)
  assert.deepEqual(f.writes, [])
})

test('旧 changes 数组仍原样携带网段、接口、引用插入、修改删除及 ROUTE', async () => {
  const changes = [
    { ...change, payload: { action: 'permit', binding_scope: 'interface', ingress_interfaces: ['if-test'], position_mode: 'BEFORE', position_ref: 'rule-test', match: { source_addresses: [{ kind: 'cidr', value: '192.0.2.0/24' }] } } },
    { ...change, operation: 'MODIFY', targetExternalId: 'rule-change' },
    { ...change, operation: 'DELETE', targetExternalId: 'rule-delete', payload: {} },
    { deviceId: change.deviceId, configKind: 'ROUTE', operation: 'ADD', policyConfigKey: 'ROUTE', payload: { destination: '198.51.100.0/24' } },
  ]
  const f = fixture({ risky: false, configs: ({ configKind }) => [{ value: configKind, inputMode: 'PARAMETERS' }] })
  const result = await f.run({ stop: 'preview', changes })
  assert.deepEqual(result.requestedChanges, changes.map(change => ({ ...change, policyConfigKey: change.configKind })))
  assert.deepEqual(f.writes, [])
})

test('设备支持的 deny 和 reject 在预览中保持指定的动作与匹配范围', async () => {
  for (const action of ['deny', 'reject']) {
    const f = fixture({ fields: aclFields, risky: false })
    const result = await f.run({ ...simplePreview, aclAdd: { ...simple, action } })
    assert.match(result.aclPreviewFingerprint, /^acl:[a-f0-9]{64}$/)
    assert.equal(f.previews.length, 1)
    const { payload } = f.previews[0]
    assert.equal(payload.action, action)
    assert.deepEqual(payload.match.source_addresses, [{ kind: 'ip', value: simple.sourceIp }])
    assert.deepEqual(payload.match.destination_addresses, [{ kind: 'ip', value: simple.destinationIp }])
    assert.deepEqual(payload.match.services[0].destination_ports, [{ kind: 'port', value: simple.destinationPort }])
    assert.deepEqual(f.writes, [])
  }
})

test('续办预览将长任务 ID 连同前导零原样送给上游', async () => {
  const f = fixture()
  const taskId = '0' + '2123781331989164033'.repeat(32)
  const result = await f.run({ stop: 'preview', taskId })
  assert.equal(result.taskId, taskId)
  assert.ok(f.taskReads.length >= 2)
  assert.ok(f.taskReads.every(id => id === taskId))
  assert.deepEqual(f.writes, [])
})

test('简化 ACL 生成完整的 SOC 预览入参；同一指纹才允许原规则建单和提交', async () => {
  const f = fixture({ fields: aclFields })
  const preview = await f.run(simplePreview)
  assert.match(preview.aclPreviewFingerprint, /^acl:[a-f0-9]{64}$/)
  assert.equal(preview.stage, 'risk-confirmation-required')
  assert.deepEqual(f.writes, [])
  assert.deepEqual(f.previews, [{ deviceId: 'fw-test', configKind: 'ACL', operation: 'ADD', policyConfigKey: 'ACL', payload: {
    enabled: '1', action: 'permit', binding_scope: 'global', direction: 'inbound', address_family: 'ipv4', position_mode: 'FIRST',
    match: { source_addresses: [{ kind: 'ip', value: '192.0.2.1' }], destination_addresses: [{ kind: 'ip', value: '192.0.2.2' }],
      source_negated: false, destination_negated: false, services: [{ kind: 'inline', protocol: 'tcp', source_ports: [{ kind: 'any' }], destination_ports: [{ kind: 'port', value: 443 }] }] },
  } }])
  const confirmed = { ...simpleApply, aclPreviewFingerprint: preview.aclPreviewFingerprint }
  assert.equal((await f.run(confirmed)).stage, 'risk-confirmation-required')
  assert.deepEqual(f.writes, [])
  await f.run({ ...confirmed, riskAck: { fingerprint: preview.riskReview.fingerprint, reason } })
  assert.deepEqual(f.writes.map(x => x.name), ['create_admin_dispatch_task', 'submit_admin_dispatch_task'])
  assert.deepEqual(f.writes[0].args.body.changes, [f.previews[0]])
  assert.ok(f.previews.every(item => JSON.stringify(item) === JSON.stringify(f.previews[0])))
  assert.deepEqual(submitted(f), [{ id: '123', body: { reviewFingerprint: 'soc-fingerprint', riskAccepted: true, riskReason: reason } }])
})

test('简化 ACL 不接受缺指纹或预览后规则、位置变化，无风险也阻断建单', async () => {
  const f = fixture({ fields: aclFields, risky: false })
  const { aclPreviewFingerprint } = await f.run(simplePreview)
  assert.ok(aclPreviewFingerprint)
  for (const input of [simpleApply, { ...simpleApply, aclPreviewFingerprint, aclAdd: { ...simple, destinationPort: 444 } }]) {
    assert.equal((await f.run(input)).stage, 'preview-confirmation-required')
  }
  assert.deepEqual(f.writes, [])
  const moved = fixture({ fields: aclFields, risky: false, render: '已重新渲染的位置' })
  assert.equal((await moved.run({ ...simpleApply, aclPreviewFingerprint })).stage, 'preview-confirmation-required')
  assert.deepEqual(moved.writes, [])
  const noRender = fixture({ fields: aclFields, risky: false, render: '' })
  const incomplete = await noRender.run({ ...simpleApply, aclPreviewFingerprint })
  assert.equal(incomplete.aclPreviewFingerprint, undefined)
  assert.match(incomplete.message, /未返回可核对的 ACL 渲染结果/)
  assert.deepEqual(noRender.writes, [])
  await f.run({ ...simpleApply, aclPreviewFingerprint })
  assert.deepEqual(submitted(f), [{ id: '123', body: { reviewFingerprint: 'soc-fingerprint' } }])
})

test('changes 对象的形状或设备合同不成立时，停在参数准备且不建单', async () => {
  const { ruleName, ...noRuleName } = h3cValues
  const { direction, positionMode, ...noDirectionOrPosition } = simple
  const fieldsWith = (fieldName, patch) => h3cFields.map(field => field.fieldName === fieldName ? { ...field, ...patch } : field)
  for (const [options, changes, expected, fieldsCalled] of [
    [{}, { ...h3cValues, sourceIp: '192.0.2.1/32' }, /单个 IPv4/, false],
    [{}, { ...h3cValues, destinationIp: '2001:db8::1' }, /单个 IPv4/, false],
    [{}, noRuleName, /缺少策略参数：rule_name（changes.ruleName）/, true],
    [{}, { ...h3cValues, ruleName: '含空格的 规则名' }, /不符合当前格式：rule_name/, true],
    [{}, { ...h3cValues, direction: 'both' }, /不支持策略参数：direction/, true],
    [{}, { ...h3cValues, positionMode: 'FIRST' }, /不在当前枚举中：position_mode/, true],
    [{}, { ...h3cValues, action: 'reject' }, /不在当前枚举中：action/, true],
    [{ fields: aclFields }, noDirectionOrPosition, /缺少策略参数：direction（changes.direction）/, true],
    [{ fields: aclFields }, { ...noDirectionOrPosition, direction }, /缺少策略参数：position_mode（changes.positionMode）/, true],
    [{ fields: aclFields }, { ...simple, direction: 'both' }, /不在当前枚举中：direction/, true],
    [{ fields: aclFields.map(field => field.fieldName === 'direction' ? { ...field, enumValuesJson: null } : field) }, simple, /无法核实实时 ACL 字段允许值：direction/, true],
    [{ fields: fieldsWith('position_mode', { enumValuesJson: null }) }, h3cValues, /无法核实实时 ACL 字段允许值：position_mode/, true],
    [{ fields: [] }, h3cValues, /实时 ACL 字段合同/, true],
    [{ fields: { records: h3cFields, total: h3cFields.length + 1 } }, h3cValues, /无法核实完整的实时 ACL 字段合同/, true],
    [{ fields: { records: h3cFields, success: false } }, h3cValues, /无法核实完整的实时 ACL 字段合同/, true],
    [{ fields: [...h3cFields, h3cFields[0]] }, h3cValues, /无法核实实时 ACL 字段合同/, true],
    [{ fields: fieldsWith('match', { required: 'true' }) }, h3cValues, /无法核实实时 ACL 字段合同/, true],
    [{ fields: fieldsWith('action', { enumValuesJson: '"permit"' }) }, h3cValues, /无法核实实时 ACL 字段枚举：action/, true],
    [{ fields: fieldsWith('rule_name', { validationPattern: '[' }) }, h3cValues, /无法核实实时 ACL 字段格式：rule_name/, true],
    [{ fields: [...h3cFields, { fieldName: 'ingress_interfaces', required: true }] }, h3cValues, /当前业务对象不能提供/, true],
    [{ devices: [{ deviceId: 'another-device' }] }, h3cValues, /执行设备不唯一或不支持下发/, false],
    [{ configs: [{ value: 'A', inputMode: 'PARAMETERS' }, { value: 'B', inputMode: 'PARAMETERS' }] }, h3cValues, /策略配置不唯一/, false],
    [{ configs: { records: [{ value: 'ACL', inputMode: 'PARAMETERS' }], total: 2 } }, h3cValues, /无法核实完整的策略配置目录/, false],
    [{ configs: [{ value: 'ACL', inputMode: 'PARAMETERS' }, { value: 'ACL', inputMode: 'PARAMETERS' }] }, { ...h3cValues, policyConfigKey: 'ACL' }, /策略配置不唯一/, false],
    [{}, { ...h3cValues, policyConfigKey: 'unlisted' }, /配置不唯一或已失效/, false],
    [{ configs: [{ inputMode: 'PARAMETERS' }] }, h3cValues, /无法核实当前策略配置键/, false],
    [{ configs: [{ value: 'ACL' }] }, h3cValues, /无法核实当前 ACL 配置支持参数方式/, false],
    [{ configs: [{ value: 'ACL', inputMode: 'COMMAND' }] }, h3cValues, /不支持参数方式/, false],
  ]) {
    const f = fixture({ fields: h3cFields, ...options })
    // 使用 apply 证明无效输入无法进入任何写步骤；所有外部操作由夹具替代。
    await assert.rejects(f.run({ stop: 'apply', name: 'outer-title', changes }), expected)
    assert.equal(f.calls.includes('get_admin_dispatch_task_input_fields'), fieldsCalled)
    assert.ok(!f.calls.includes('preview_admin_dispatch_task'))
    assert.deepEqual(f.writes, [])
  }
})

test('同次实时校验可返回必填、枚举和格式证据，仍停在原失败节点', async () => {
  const { ruleName, ...missingName } = h3cValues
  const scoped = { deviceId: h3cValues.deviceId, configKind: 'ACL', operation: 'ADD', policyConfigKey: 'ACL', itemIndex: 0 }
  const pattern = h3cFields.find(field => field.fieldName === 'rule_name').validationPattern
  for (const [changes, error, issue] of [
    [missingName, /缺少策略参数：rule_name/u, { kind: 'required', field: 'rule_name', inputPath: ['changes', 'ruleName'], pattern }],
    [{ ...h3cValues, action: 'reject' }, /不在当前枚举中：action/u, { kind: 'enum', field: 'action', inputPath: ['changes', 'action'], allowedValues: ['permit', 'deny'] }],
    [{ ...h3cValues, ruleName: '含空格的 规则名' }, /不符合当前格式：rule_name/u, { kind: 'format', field: 'rule_name', inputPath: ['changes', 'ruleName'], pattern }],
  ]) {
    const f = fixture({ fields: h3cFields, risky: false })
    await assert.rejects(f.run({ stop: 'preview', changes }), error)
    const evidence = f.progress.filter(row => row.parameterIssue)
    assert.deepEqual(evidence.map(row => [row.node, row.parameterIssue]), [
      ['root/resolve', { schemaVersion: 1, ...scoped, ...issue }],
    ])
    assert.ok(f.progress.some(row => row.node === 'root/resolve' && row.status === 'failed'))
    assert.equal(f.preparation.filter(row => row.name === 'get_admin_dispatch_task_input_fields').length, 1)
    assert.deepEqual([f.previews, f.writes], [[], []])
  }
})

test('策略参数证据随失败运行回执保留，不把预览变成成功', async t => {
  const directory = await mkdtemp(resolve(tmpdir(), 'policy-validation-run-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const input = { stop: 'preview', changes: { ...h3cValues, positionMode: 'FIRST' } }
  const f = fixture({ fields: h3cFields, risky: false })
  const run = await f.storedRun(input, directory)
  assert.match(run.run_id, /^run-/u)
  assert.equal(run.status, 'failed')
  assert.deepEqual(run.input, input)
  assert.equal(run.result, undefined)
  assert.equal(run.error, 'LFX 流程执行失败，请查看节点进度')
  assert.equal(run.nodes['root/resolve'].status, 'failed')
  assert.match(run.nodes['root/resolve'].error, /不在当前枚举中：position_mode/u)
  assert.deepEqual(run.nodes['root/resolve'].parameterIssue.allowedValues, ['LAST'])
  assert.equal(run.metrics.requests, 3)
  assert.deepEqual([f.previews, f.writes], [[], []])
})

test('完整变更按原数组位置和配置键返回参数反馈，配置未绑定或写入请求不附补正选项', async () => {
  const changeOf = (payload, policyConfigKey = 'ROUTE') => ({
    deviceId: change.deviceId, configKind: 'ROUTE', operation: 'MODIFY', targetExternalId: 'fixture-route',
    ...(policyConfigKey ? { policyConfigKey } : {}), payload,
  })
  const config = { configs: [{ value: 'ROUTE', inputMode: 'PARAMETERS' }], fields: [
    { fieldName: 'metric', required: true, enumValuesJson: '[10,20]' },
  ] }
  const f = fixture(config)
  await assert.rejects(f.run({ stop: 'preview', changes: [changeOf({ metric: 10 }), changeOf({ metric: 30 })] }), /不在当前枚举中：metric/u)
  assert.deepEqual(f.progress.find(row => row.parameterIssue)?.parameterIssue, {
    schemaVersion: 1, deviceId: change.deviceId, configKind: 'ROUTE', operation: 'MODIFY', policyConfigKey: 'ROUTE', itemIndex: 1,
    inputPath: ['changes', 1, 'payload', 'metric'], kind: 'enum', field: 'metric', allowedValues: [10, 20],
  })
  assert.deepEqual([f.previews, f.writes], [[], []])
  for (const [stop, key] of [['preview', null], ['apply', 'ROUTE']]) {
    const unchanged = fixture(config)
    await assert.rejects(unchanged.run({ stop, changes: [changeOf({ metric: 30 }, key)] }), /不在当前枚举中：metric/u)
    assert.equal(unchanged.progress.some(row => row.parameterIssue), false)
    assert.deepEqual([unchanged.previews, unchanged.writes], [[], []])
  }
})

test('反馈只提供同时满足实时枚举和格式的值，无交集时保留原拒绝', async () => {
  const changes = { ...h3cValues, action: 'reject' }
  for (const [validationPattern, expected] of [['^deny$', ['deny']], ['^other$', undefined]]) {
    const fields = h3cFields.map(field => field.fieldName === 'action' ? { ...field, validationPattern } : field)
    const f = fixture({ fields })
    await assert.rejects(f.run({ stop: 'preview', changes }), /不在当前枚举中：action/u)
    const feedback = f.progress.filter(row => row.parameterIssue)
    assert.equal(feedback.length, expected ? 1 : 0)
    assert.deepEqual(feedback[0]?.parameterIssue.allowedValues, expected)
    assert.deepEqual([f.previews, f.writes], [[], []])
  }
})

test('正常、损坏合同和不可安全展示的枚举不产生补正提示', async () => {
  for (const [fields, expected] of [[h3cFields, null],
    [h3cFields.map(field => field.fieldName === 'action' ? { ...field, enumValuesJson: 'null' } : field), /无法核实实时 ACL 字段枚举/u],
    [h3cFields.map(field => field.fieldName === 'action' ? { ...field, enumValuesJson: '[{"text":"非标量选项"}]' } : field), /不在当前枚举中：action/u]]) {
    const f = fixture({ fields })
    if (expected) await assert.rejects(f.run(objectPreview), expected)
    else {
      const result = await f.run(objectPreview)
      assert.equal(result.items[0].status, 'ready')
      assert.equal(f.calls.length, 4)
    }
    assert.equal(f.progress.some(row => row.parameterIssue), false)
    assert.deepEqual(f.writes, [])
  }
})

test('设备实时合同不匹配或地址不在范围时不调用 SOC 预览', async () => {
  for (const [options, input, error] of [
    [{ fields: aclFields }, { ...simplePreview, aclAdd: { ...simple, sourceIp: '192.0.2.1/32' } }, /单个 IPv4/],
    [{ fields: aclFields.filter(field => field.fieldName !== 'match') }, simplePreview, /实时 ACL 字段合同/],
    [{ fields: [...aclFields, { fieldName: 'ingress_interfaces', required: true }] }, simplePreview, /缺少策略参数：ingress_interfaces/],
    [{ fields: aclFields, configs: [{ value: 'OTHER', inputMode: 'PARAMETERS' }] }, simplePreview, /不支持 aclAdd/],
    [{ fields: aclFields.map(field => field.fieldName === 'action' ? { ...field, enumValuesJson: '["deny"]' } : field) }, simplePreview, /不在当前枚举中：action/],
  ]) {
    const f = fixture(options)
    await assert.rejects(f.run(input), error)
    assert.deepEqual(f.previews, [])
    assert.deepEqual(f.writes, [])
  }
})

test('风险预览只读；同一预览和实际预检一致时提交三个字段，待审批不执行', async () => {
  const f = fixture()
  const preview = await f.run(previewInput)
  assert.equal(preview.stage, 'risk-confirmation-required')
  assert.match(preview.riskReview.fingerprint, /^preview:[a-f0-9]{64}$/)
  assert.deepEqual(f.writes, [])
  await f.run({ ...applyInput, riskAck: { fingerprint: preview.riskReview.fingerprint, reason } })
  assert.deepEqual(submitted(f), [{ id: '123', body: { reviewFingerprint: 'soc-fingerprint', riskAccepted: true, riskReason: reason } }])
  assert.ok(!f.writes.some(x => x.name === 'execute_admin_dispatch_task'))
})

test('缺确认、理由为空、旧预览指纹或预览不完整均不建单', async () => {
  const setup = fixture()
  const fingerprint = (await setup.run(previewInput)).riskReview.fingerprint
  for (const riskAck of [undefined, { fingerprint, reason: '  ' }, { fingerprint: 'wrong', reason }]) {
    const f = fixture()
    const result = await f.run({ ...applyInput, ...(riskAck && { riskAck }) })
    assert.equal(result.stage, 'risk-confirmation-required')
    assert.deepEqual(f.writes, [])
  }
  const f = fixture({ previewBlocked: true })
  const result = await f.run(applyInput)
  assert.equal(result.items[0].status, 'blocked')
  assert.deepEqual(f.writes, [])
})

test('实际预检变更只保留原草稿；新确认可续办同一个任务', async () => {
  const original = fixture()
  const fingerprint = (await original.run(previewInput)).riskReview.fingerprint
  const f = fixture({ altered: true })
  const result = await f.run({ ...applyInput, riskAck: { fingerprint, reason } })
  assert.equal(result.stage, 'risk-confirmation-required')
  assert.equal(result.taskId, '123')
  assert.deepEqual(submitted(f), [])
  assert.equal(f.writes.filter(x => x.name === 'create_admin_dispatch_task').length, 1)
  const draft = await f.run(draftPreviewInput)
  assert.equal(draft.riskReview.fingerprint, result.riskReview.fingerprint)
  await f.run({ ...draftApplyInput, riskAck: { fingerprint: draft.riskReview.fingerprint, reason } })
  assert.deepEqual(submitted(f), [{ id: '123', body: { reviewFingerprint: 'soc-fingerprint', riskAccepted: true, riskReason: reason } }])
  assert.equal(f.writes.filter(x => x.name === 'create_admin_dispatch_task').length, 1)
})

test('硬阻断、SOC 指纹缺失与原任务指纹变化都不提交', async () => {
  const original = fixture()
  const fingerprint = (await original.run(draftPreviewInput)).riskReview.fingerprint
  for (const flags of [{ hard: true }, { noFingerprint: true }, { altered: true }, { initialStatus: 'APPROVED' }]) {
    const f = fixture(flags)
    await f.run({ ...draftApplyInput, riskAck: { fingerprint, reason } })
    assert.deepEqual(f.writes, [])
  }
})

const confirmedApply = (preview, input = simpleApply) => ({ ...input,
  ...(preview.aclPreviewFingerprint ? { aclPreviewFingerprint: preview.aclPreviewFingerprint } : {}),
  dispatchPreviewFingerprint: preview.dispatchPreviewFingerprint,
  ...(preview.riskReview ? { riskAck: { fingerprint: preview.riskReview.fingerprint, reason } } : {}),
})

test('changes 对象也须沿用当次下发指纹，名称、原因或规则变化都不能建单', async () => {
  const f = fixture({ controlled: true, fields: h3cFields, risky: false })
  const input = { ...objectPreview, name: '测试变更', changeReason: '离线测试' }
  const preview = await f.run(input)
  assert.match(preview.dispatchPreviewFingerprint, /^dispatch:[a-f0-9]{64}$/)
  const confirmed = confirmedApply(preview, { ...input, stop: 'apply' })
  for (const changed of [
    { ...confirmed, dispatchPreviewFingerprint: undefined },
    { ...confirmed, name: undefined },
    { ...confirmed, changeReason: '另一项变更原因' },
    { ...confirmed, changes: { ...h3cValues, destinationPort: 81 } },
  ]) {
    assert.equal((await f.run(changed)).stage, 'preview-confirmation-required')
    assert.deepEqual(f.writes, [])
  }
  const result = await f.run(confirmed)
  assert.deepEqual(f.writes.map(write => write.name), ['create_admin_dispatch_task', 'submit_admin_dispatch_task', 'approve_workflow_task', 'execute_admin_dispatch_task'])
  assert.deepEqual(f.writes[0].args.body, { name: input.name, changeReason: input.changeReason, changes: preview.requestedChanges })
  assert.equal(result.taskId, '123')
})

test('地址成员或掩码变化使旧下发指纹失效，SOC 渲染相同也不写入', async () => {
  const f = fixture({ controlled: true, fields: h3cFields, risky: false })
  const changes = { ...addressValues, sourceAddresses: ['192.0.2.0/24', '203.0.113.5'], destinationAddresses: ['198.51.100.0/24'] }
  const preview = await f.run({ stop: 'preview', changes })
  assert.match(preview.dispatchPreviewFingerprint, /^dispatch:[a-f0-9]{64}$/)
  const confirmed = confirmedApply(preview, { stop: 'apply', changes })
  for (const patch of [
    { sourceAddresses: ['192.0.2.0/24', '203.0.113.6'] },
    { destinationAddresses: ['198.51.100.0/25'] },
    { sourceAddresses: ['192.0.2.0/24'] },
  ]) {
    const result = await f.run({ ...confirmed, changes: { ...changes, ...patch } })
    assert.equal(result.stage, 'preview-confirmation-required')
    assert.equal(result.items[0].preview.renderedCommand, preview.items[0].preview.renderedCommand)
    assert.match(result.dispatchPreviewFingerprint, /^dispatch:[a-f0-9]{64}$/)
    assert.notEqual(result.dispatchPreviewFingerprint, preview.dispatchPreviewFingerprint)
    assert.deepEqual(f.writes, [])
  }
  await f.run(confirmed)
  assert.deepEqual(f.writes.map(write => write.name), ['create_admin_dispatch_task', 'submit_admin_dispatch_task', 'approve_workflow_task', 'execute_admin_dispatch_task'])
  assert.deepEqual(f.writes[0].args.body.changes, preview.requestedChanges)
})

test('没有相同预览指纹或缺少审批连接时，不创建或送审', async () => {
  const f = fixture({ controlled: true, missingWorkflow: true, fields: aclFields, risky: false })
  const preview = await f.run(simplePreview)
  assert.match(preview.dispatchPreviewFingerprint, /^dispatch:[a-f0-9]{64}$/)
  const input = confirmedApply(preview)
  assert.equal((await f.run({ ...input, dispatchPreviewFingerprint: undefined })).stage, 'preview-confirmation-required')
  assert.equal((await f.run({ ...input, name: '不同的任务名称' })).stage, 'preview-confirmation-required')
  assert.equal((await f.run(input)).stage, 'approval-connection-unavailable')
  assert.deepEqual(f.writes, [])
})

test('现有两个 SOC 连接可对同一原任务审批一次并下发，不续办历史任务', async () => {
  const f = fixture({ controlled: true, fields: aclFields, risky: false })
  const preview = await f.run(simplePreview)
  const input = confirmedApply(preview)
  const result = await f.run(input)
  assert.equal(result.taskId, '123')
  assert.equal(result.approvalObserved, true)
  assert.equal(result.task.status, 'EXECUTING')
  const operations = ['create_admin_dispatch_task', 'submit_admin_dispatch_task', 'approve_workflow_task', 'execute_admin_dispatch_task']
  assert.deepEqual(f.writes.map(write => write.name), operations)
  assert.equal((await f.run(draftApplyInput)).stage, 'existing-task-not-draft')
  assert.deepEqual(f.writes.map(write => write.name), operations)
})

test('按预览指纹续办同一草稿，不重新建单，也不重办已送审的任务', async () => {
  const f = fixture({ controlled: true })
  const preview = await f.run(draftPreviewInput)
  assert.match(preview.dispatchPreviewFingerprint, /^draft:[a-f0-9]{64}$/)
  assert.deepEqual(f.writes, [])
  const input = confirmedApply(preview, draftApplyInput)
  const result = await f.run(input)
  assert.equal(result.taskId, '123')
  assert.equal(result.approvalObserved, true)
  assert.equal(result.task.status, 'EXECUTING')
  const operations = ['submit_admin_dispatch_task', 'approve_workflow_task', 'execute_admin_dispatch_task']
  assert.deepEqual(f.writes.map(write => write.name), operations)
  assert.equal((await f.run(input)).stage, 'existing-task-not-draft')
  assert.deepEqual(f.writes.map(write => write.name), operations)
})

test('风险分支必传说明，并原样转给 SOC', async () => {
  const f = fixture({ controlled: true, fields: aclFields })
  const preview = await f.run(simplePreview)
  const fixed = '系统记录：用户确认接受本次展示的预检风险，并授权 SOC 服务身份办理本次审批及审批通过后执行一次。'
  const input = confirmedApply(preview)
  assert.equal((await f.run({ ...input, riskAck: undefined })).stage, 'risk-confirmation-required')
  await assert.rejects(f.run({ ...input, riskAck: { fingerprint: input.riskAck.fingerprint } }), /组合输入无效/)
  assert.deepEqual(f.writes, [])
  assert.equal((await f.run({ ...input, riskAck: { ...input.riskAck, reason: fixed } })).approvalObserved, true)
  const [submission] = submitted(f)
  assert.equal(submission.body.riskAccepted, true)
  assert.equal(submission.body.riskReason, fixed)
})

test('审批明确拒绝或业务回执缺字段，都不下发', async () => {
  for (const [approvalBody, stage] of [[{ code: 403, success: false }, 'approval-rejected'], [{ code: 200 }, 'approval-unknown']]) {
    const f = fixture({ controlled: true, fields: aclFields, risky: false, approvalBody })
    const result = await f.run(confirmedApply(await f.run(simplePreview)))
    assert.equal(result.stage, stage)
    assert.deepEqual(f.writes.map(write => write.name), ['create_admin_dispatch_task', 'submit_admin_dispatch_task', 'approve_workflow_task'])
  }
})

test('SOC 回读串到其他任务时，不预检、送审或审批', async () => {
  const f = fixture({ controlled: true, fields: aclFields, risky: false, wrongReadbackId: true })
  const existing = await f.run(draftPreviewInput)
  assert.equal(existing.stage, 'task-binding-unavailable')
  assert.deepEqual(f.writes, [])
  const preview = await f.run(simplePreview)
  const result = await f.run(confirmedApply(preview))
  assert.equal(result.stage, 'task-binding-unavailable')
  assert.equal(result.taskId, '123')
  assert.deepEqual(f.writes.map(write => write.name), ['create_admin_dispatch_task'])
  assert.ok(!f.calls.includes('precheck_admin_dispatch_task'))
})

test('确认后到送审前原草稿规则被修改，不送审或审批', async () => {
  const f = fixture({ controlled: true, fields: aclFields, risky: false, changedDraftAtSubmit: true })
  const preview = await f.run(simplePreview)
  const result = await f.run(confirmedApply(preview))
  assert.equal(result.stage, 'preview-confirmation-required')
  assert.equal(result.taskId, '123')
  assert.deepEqual(f.writes.map(write => write.name), ['create_admin_dispatch_task'])
  assert.deepEqual(f.taskReads, ['123', '123'])
  assert.ok(!f.calls.includes('precheck_admin_dispatch_task'))
})

test('审批回执丢失仅查原任务，即使读到批准也不下发或重发审批', async () => {
  const f = fixture({ controlled: true, lostApproval: true, fields: aclFields, risky: false })
  const preview = await f.run(simplePreview)
  const result = await f.run(confirmedApply(preview))
  assert.equal(result.stage, 'approval-unknown')
  assert.equal(result.approvalObserved, true)
  assert.deepEqual(f.writes.map(write => write.name), ['create_admin_dispatch_task', 'submit_admin_dispatch_task', 'approve_workflow_task'])
})

test('下发回执丢失只观察同一原任务，不补发或重建', async () => {
  const f = fixture({ controlled: true, lostExecute: true, fields: aclFields, risky: false })
  const preview = await f.run(simplePreview)
  const input = confirmedApply(preview)
  const result = await f.run(input)
  assert.equal(result.stage, 'execute-unknown')
  assert.equal(result.taskId, '123')
  assert.equal(result.task.status, 'EXECUTING')
  assert.equal(result.deviceReadback, undefined)
  assert.equal((await f.run(draftApplyInput)).stage, 'existing-task-not-draft')
  assert.deepEqual(f.writes.map(write => write.name), ['create_admin_dispatch_task', 'submit_admin_dispatch_task', 'approve_workflow_task', 'execute_admin_dispatch_task'])
})

test('无风险沿用原提交链，不要求理由或发送风险接受字段', async () => {
  const f = fixture({ risky: false })
  const preview = await f.run(previewInput)
  assert.equal(preview.riskReview, undefined)
  await f.run(applyInput)
  assert.deepEqual(submitted(f), [{ id: '123', body: { reviewFingerprint: 'soc-fingerprint' } }])
  assert.equal(f.calls.filter(x => x === 'precheck_admin_dispatch_task').length, 1)
})
