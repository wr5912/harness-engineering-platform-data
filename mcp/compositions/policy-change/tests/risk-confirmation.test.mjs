import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import test from 'node:test'

const root = resolve(import.meta.dirname, '../../../..')
const mcp = `${process.env.HARNESS_PROGRAM_ROOT}/platform/plugin/src/mcp`
const { lfxWorkflow } = await import(`${mcp}/lfx-runtime.ts`)
const { fromJSONSchema } = createRequire(`${mcp}/definition.ts`)('zod')
const { loadLfxBundle } = await import(`${mcp}/lfx-assets.ts`)
const change = { deviceId: 'fw-test', configKind: 'ACL', operation: 'ADD', payload: { action: 'permit', port: 443 } }
const report = {
  deviceId: change.deviceId, status: 'HAS_OPT', changeIntroducesHard: false,
  baseline: { hash: 'baseline-test', stale: false },
  conflicts: [{ externalId: 'planned:new', earlierExternalId: 'demo-rule', type: 'PARTIAL_OVERLAP', blocksSubmission: false }],
  optimizations: [], positionHints: [], mergeSuggestions: [], unanalyzed: [], policyBehaviors: [],
}
const reason = '系统记录：用户已确认接受本次展示的预检风险并同意提交审批。'
const config = { kind: 'workflow', engine: 'lfx', workflow: 'policy-change', title: '策略变更', connections: { ingest: 'ingest' } }
const registered = lfxWorkflow(root, 'policy-change', {}, () => assert.fail('入口验证不访问 SOC'))
const entryWorkflow = registered.native.resolve
  ? (await registered.native.resolve(config)).workflow
  : (await import('data:text/javascript;base64,' + Buffer.from(loadLfxBundle(root, 'policy-change', config).typescript).toString('base64'))).create(() => assert.fail('读取 Schema 不访问 SOC'))
const validateWorkflowInput = (inputSchema, input) => {
  const parsed = fromJSONSchema(inputSchema).safeParse(input)
  if (!parsed.success) throw new Error('组合输入无效：' + parsed.error.message)
  return parsed.data
}
const compositionInput = input => validateWorkflowInput(entryWorkflow.inputSchema, input)
const simple = { deviceId: change.deviceId, sourceIp: '192.0.2.1', destinationIp: '192.0.2.2', protocol: 'tcp', destinationPort: 443, enabled: '1', action: 'permit', bindingScope: 'global', direction: 'inbound', positionMode: 'FIRST' }
const aclFields = [
  ...Object.entries({ enabled: ['1', '0'], action: ['permit', 'deny', 'reject'], binding_scope: ['global', 'interface'], direction: ['inbound', 'outbound'], address_family: ['ipv4'], position_mode: ['FIRST', 'BEFORE'] })
    .map(([fieldName, values]) => ({ fieldName, required: true, enumValuesJson: JSON.stringify(values) })),
  { fieldName: 'match', required: true, enumValuesJson: null },
  { fieldName: 'description', required: false, enumValuesJson: null },
]

function fixture({ risky = true, hard = false, altered = false, noFingerprint = false, previewBlocked = false, initialStatus = 'DRAFT', fields = [], render = '规则预览', configs = [{ value: 'ACL', inputMode: 'PARAMETERS' }], controlled = false, missingWorkflow = false, lostApproval = false, approvalBody = { code: 200, success: true }, lostExecute = false, wrongReadbackId = false, changedDraftAtSubmit = false } = {}) {
  const account = 'svc_mcp_ro', taskNo = 'PDTEST-0123', instanceId = 'workflow-test', approvalId = 'approval-test'
  const runConfig = controlled ? { ...config, options: { autoApproveAndDispatch: true, workflowServiceAccount: account }, connections: { ...config.connections, ...(!missingWorkflow ? { workflow: 'workflow' } : {}) } } : config
  let approvalUsed = false
  let draftReads = 0
  const writes = []
  const calls = []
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
      return { content: [{ type: 'text', text: JSON.stringify(approvalBody) }] }
    }
    if (name === 'preview_admin_dispatch_task') previews.push(args.body)
    if (name === 'get_admin_dispatch_task_by_id' || name === 'precheck_admin_dispatch_task') taskReads.push(args.id)
    if (name === 'get_admin_dispatch_task_by_id' && status === 'DRAFT') draftReads++
    if (/^(create|submit|execute)_/.test(name)) writes.push({ name, args })
    if (name === 'execute_admin_dispatch_task' && lostExecute) {
      status = 'EXECUTING'
      throw new Error('下发回执超时')
    }
    const result = name === 'get_ingest_dispatch_dispatchable_devices' ? [{ deviceId: change.deviceId }]
      : name === 'get_admin_dispatch_task_policy_configs' ? configs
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
    return { code: 200, data: result }
  }
  const source = lfxWorkflow(root, 'policy-change', {}, invoke)
  return { writes, calls, previews, taskReads, async run(input) {
    const workflow = source.native.resolve ? (await source.native.resolve(runConfig)).workflow : source
    input = validateWorkflowInput(entryWorkflow.inputSchema, input)
    const signal = AbortSignal.timeout(60000)
    const shared = await workflow.prepare(input, runConfig, signal)
    return workflow.execute(input, runConfig, { signal, shared, runId: 'test-no-soc', call: fn => fn(), map: (items, fn) => Promise.all(items.map(fn)), progress() {} })
  } }
}
const previewInput = { stop: 'preview', changes: [change] }
const applyInput = { stop: 'apply', changes: [change] }
const draftPreviewInput = { stop: 'preview', taskId: '123' }
const draftApplyInput = { stop: 'apply', taskId: '123' }
const submitted = f => f.writes.filter(x => x.name === 'submit_admin_dispatch_task').map(x => x.args)

const simplePreview = { stop: 'preview', aclAdd: simple }
const simpleApply = { stop: 'apply', aclAdd: simple }

test('实际入口校验接受简化对象，拒绝字符串、混传与无效字段', () => {
  assert.deepEqual(compositionInput(simplePreview), simplePreview)
  for (const value of [
    { stop: 'preview', changes: JSON.stringify([change]) },
    { ...simplePreview, aclAdd: JSON.stringify(simple) },
    { ...simplePreview, changes: [change] },
    { ...simplePreview, taskId: '123' },
    { stop: 'preview', taskId: 123 },
    { ...simplePreview, aclAdd: { ...simple, destinationPort: '443' } },
    { ...simplePreview, aclAdd: { ...simple, destinationPort: 65536 } },
    { ...simplePreview, aclAdd: { ...simple, positionMode: 'BEFORE' } },
    { ...simplePreview, aclAdd: { ...simple, sourcePorts: [123] } },
  ]) assert.throws(() => compositionInput(value), /组合输入无效/)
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
