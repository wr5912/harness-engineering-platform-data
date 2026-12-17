import assert from 'node:assert/strict'
import test from 'node:test'
import { pendingPolicyApproval, matchesPolicyApprovalTask, policyDispatchReady, opnsenseAclReadback } from '../../compositions/policy-change/src/approval-evidence.ts'

const binding = { taskId: '123', taskNo: 'PDTEST-0123', instanceId: 'workflow-test' }
const service = 'svc_mcp_ro'
const task = { taskId: 'work-item-test', instanceId: binding.instanceId, nodeId: 'n2', nodeType: 'approval-task', status: 'PENDING', assignee: null, endTime: null }
const relation = { id: binding.taskId, taskNo: binding.taskNo, workflowInstanceId: binding.instanceId, status: 'PENDING_APPROVAL', executeAfterApproval: false, autoState: 'NONE', executedAt: null }
const node = { nodeId: task.nodeId, nodeType: task.nodeType, nodeName: '默认审批', status: 'PENDING' }
const current = { taskId: task.taskId, nodeName: node.nodeName, status: 'PENDING', assignee: null, candidatesTruncated: false, candidateUsers: [service] }
const summary = { instanceId: binding.instanceId, initiator: service, ticketTypeCode: 'POLICY_DISPATCH', status: 'RUNNING', currentNodeId: task.nodeId, activeNodes: [node], currentNodes: [current], handledNodes: [] }

test('审批待办以原 SOC 任务和唯一在办节点关联', () => {
  assert.equal(pendingPolicyApproval(summary, relation, binding, service), task.taskId)
  for (const changes of [
    { instanceId: 'other' }, { ticketTypeCode: 'OTHER_TICKET' }, { initiator: 'other' }, { status: 'COMPLETED' },
    { activeNodes: [] }, { activeNodes: [node, node] }, { currentNodes: [current, current] },
    { currentNodes: [{ ...current, assignee: 'other' }] }, { currentNodes: [{ ...current, candidatesTruncated: true }] },
    { currentNodes: [{ ...current, candidateUsers: ['other'] }] }, { handledNodes: [{ taskId: 'other' }] },
  ]) assert.equal(pendingPolicyApproval({ ...summary, ...changes }, relation, binding, service), undefined)
  for (const changes of [{ id: '124' }, { workflowInstanceId: 'other' }, { executeAfterApproval: true }, { autoState: 'PENDING' }, { executedAt: 'done' }]) {
    assert.equal(pendingPolicyApproval(summary, { ...relation, ...changes }, binding, service), undefined)
  }
})

test('准确的待办详情绑定原流程节点和审批身份', () => {
  const expected = { taskId: task.taskId, instanceId: task.instanceId, nodeId: task.nodeId }
  assert.equal(matchesPolicyApprovalTask(task, expected, 'PENDING', service), true)
  assert.equal(matchesPolicyApprovalTask({ ...task, status: 'APPROVED', assignee: service, endTime: 'end' }, expected, 'APPROVED', service), true)
  for (const changed of [{ taskId: 'other' }, { instanceId: 'other' }, { nodeId: 'n3' }, { assignee: 'other' }, { endTime: 'end' }]) {
    assert.equal(matchesPolicyApprovalTask({ ...task, ...changed }, expected, 'PENDING', service), false)
  }
  assert.equal(matchesPolicyApprovalTask({ ...task, status: 'APPROVED', assignee: 'other', endTime: 'end' }, expected, 'APPROVED', service), false)
})

test('只有批准时间匹配且没有既有设备执行的同一任务可进入下发', () => {
  const ready = { ...relation, status: 'APPROVED', approvedAt: 'approved' }
  const detail = { task: { ...ready, finishedAt: null }, deviceRuns: [] }
  assert.equal(policyDispatchReady(ready, detail, binding), true)
  for (const changed of [{ status: 'PENDING_APPROVAL' }, { executeAfterApproval: true }, { autoState: 'SCHEDULED' }, { executedAt: 'started' }, { id: '124' }, { approvedAt: 'other' }]) {
    assert.equal(policyDispatchReady({ ...ready, ...changed }, detail, binding), false)
  }
  assert.equal(policyDispatchReady(ready, { ...detail, deviceRuns: [{}] }, binding), false)
  assert.equal(policyDispatchReady(ready, { ...detail, task: { ...detail.task, finishedAt: 'finished' } }, binding), false)
})

test('原任务成功还须同时有匹配的规则标识、设备执行和回读证据', () => {
  const ruleUuid = '00000000-0000-4000-8000-000000000001'
  const change = { id: 1, taskId: '123', deviceId: 'test-device', vendor: 'opnsense', configKind: 'ACL', operation: 'ADD', status: 'APPLIED', targetExternalId: ruleUuid,
    renderedRollbackCommands: JSON.stringify({ type: 'opnsense-template-execution-v1', phase: 'VERIFIED', uuid: ruleUuid, effectiveRule: { enabled: '0' } }) }
  const run = { id: 2, taskId: '123', deviceId: 'test-device', status: 'SUCCESS', channel: 'opnsense-filter',
    sshTranscript: '=== change#1 ADD ===\n[template] 配置与运行态回读通过\n' }
  const detail = { task: { id: 123, status: 'SUCCESS', deviceCount: 1, changeCount: 1, successDeviceCount: 1, failedDeviceCount: 0 }, changes: [change], deviceRuns: [run] }
  assert.deepEqual(opnsenseAclReadback(detail, '123', run.deviceId), { changeId: '1', deviceRunId: '2', ruleUuid })
  assert.equal(opnsenseAclReadback({ ...detail, deviceRuns: [] }, '123', run.deviceId), undefined)
  assert.equal(opnsenseAclReadback({ ...detail, deviceRuns: [{ ...run, sshTranscript: '=== change#2 ADD ===\n[template] 配置与运行态回读通过\n' }] }, '123', run.deviceId), undefined)
  assert.equal(opnsenseAclReadback({ ...detail, changes: [{ ...change, targetExternalId: 'other' }] }, '123', run.deviceId), undefined)
  assert.equal(opnsenseAclReadback({ ...detail, deviceRuns: [{ ...run, sshTranscript: '=== change#1 ADD ===\n' }] }, '123', run.deviceId), undefined)
})
