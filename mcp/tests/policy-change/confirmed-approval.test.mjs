import assert from 'node:assert/strict'
import test from 'node:test'
import { confirmPolicyApproval, policyApprovalReceipt } from '../../compositions/policy-change/src/confirmed-approval.ts'

const account = 'svc_mcp_ro'
const taskId = '650', taskNo = 'PDTEST-0650', instanceId = 'workflow-test', approvalId = 'approval-test'
const initial = { id: taskId, taskNo, workflowInstanceId: instanceId, status: 'PENDING_APPROVAL', executeAfterApproval: false, autoState: 'NONE', executedAt: null }
const pending = { taskId: approvalId, instanceId, nodeId: 'n2', nodeType: 'approval-task', status: 'PENDING', assignee: null, endTime: null }
const approved = { ...initial, status: 'APPROVED', approvedAt: 'approved', finishedAt: null }
const summary = { instanceId, ticketTypeCode: 'POLICY_DISPATCH', status: 'RUNNING', initiator: account, currentNodeId: 'n2',
  activeNodes: [{ nodeId: 'n2', nodeName: '审批', nodeType: 'approval-task', status: 'PENDING' }],
  currentNodes: [{ taskId: approvalId, nodeName: '审批', status: 'PENDING', assignee: null, candidatesTruncated: false, candidateUsers: [account] }], handledNodes: [] }

function fixture({ afterStatus = 'APPROVED', approvalError = false, approvalReceipt = { accepted: true }, wrongTask = false, ambiguity = false, wrongActor = false, auto = false, alreadyDispatched = false } = {}) {
  let wrote = false
  const writes = [], progress = []
  const run = () => confirmPolicyApproval({ taskId, task: initial, serviceAccount: account,
    async readWorkflow(operation, args) {
      if (operation === 'get_workflow_instance_approval_summary') {
        assert.deepEqual(args, { instanceId })
        return ambiguity ? { ...summary, currentNodes: [...summary.currentNodes, ...summary.currentNodes] } : summary
      }
      assert.equal(operation, 'get_workflow_task_by_task_id')
      assert.deepEqual(args, { taskId: approvalId })
      if (!wrote) return wrongTask ? { ...pending, instanceId: 'wrong' } : pending
      return { ...pending, status: afterStatus, assignee: wrongActor ? 'other' : account, endTime: 'completed' }
    },
    async readPolicy(operation, args) {
      const current = wrote && afterStatus === 'APPROVED' ? approved : initial
      if (operation === 'get_dispatch_task_by_workflow_tracking') {
        assert.deepEqual(args, { instanceId })
        return auto ? { ...current, executeAfterApproval: true } : current
      }
      assert.equal(operation, 'get_admin_dispatch_task_by_id')
      assert.deepEqual(args, { id: taskId })
      return { task: current, deviceRuns: alreadyDispatched ? [{}] : [] }
    },
    async approveOnce(operation, args) {
      writes.push([operation, args]); wrote = true
      if (approvalError) throw new Error('无有效审批回执')
      return approvalReceipt
    }, progress: event => progress.push(event),
  })
  return { run, writes, progress }
}

test('审批回执严格区分 ResultVoid 业务接受、拒绝与未知', () => {
  const accepted = { code: 200, success: true }, denied = { code: 403, success: false }
  const wrap = body => ({ content: [{ type: 'text', text: JSON.stringify(body) }] })
  assert.deepEqual(policyApprovalReceipt(wrap(accepted)), { accepted: true })
  assert.deepEqual(policyApprovalReceipt(wrap(denied)), { accepted: false })
  for (const raw of [{ code: 200 }, { code: '200', success: true }, { code: 500, success: false },
    wrap({ code: 200, success: false }), { ...wrap(accepted), isError: true },
    { ...wrap(accepted), structuredContent: denied }, { content: [{ type: 'text', text: 'HTTP 200' }] }]) {
    assert.equal(policyApprovalReceipt(raw), undefined)
  }
})

test('审批原单一次，并用同一待办和同一下发任务回读确认可执行', async () => {
  const f = fixture(), result = await f.run()
  assert.equal(result.proceed, true)
  assert.equal(result.task.id, taskId)
  assert.equal(result.approvalTaskId, approvalId)
  assert.deepEqual(f.writes, [['approve_workflow_task', { taskId: approvalId, body: { comment: '策略变更编排办理原待办；策略下发任务 PDTEST-0650' } }]])
  assert.deepEqual(f.progress.map(event => event.approval), ['dispatching', 'approved'])
})

test('待办歧义、流程不匹配或启用了 SOC 自动执行时审批零写入', async () => {
  for (const condition of [{ wrongTask: true }, { ambiguity: true }, { auto: true }]) {
    const f = fixture(condition), result = await f.run()
    assert.equal(result.proceed, false)
    assert.equal(result.stage, 'approval-binding-unavailable')
    assert.equal(f.writes.length, 0)
  }
})

test('回执未知、未获批、批准者不对或已有执行均不进入下发', async () => {
  for (const [condition, stage] of [
    [{ approvalError: true }, 'approval-unknown'], [{ approvalReceipt: { code: 200 } }, 'approval-unknown'],
    [{ approvalReceipt: { accepted: false } }, 'approval-rejected'], [{ afterStatus: 'PENDING' }, 'approval-not-ready'],
    [{ wrongActor: true }, 'approval-not-ready'], [{ alreadyDispatched: true }, 'approval-not-ready'],
  ]) {
    const f = fixture(condition), result = await f.run()
    assert.equal(result.proceed, false)
    assert.equal(result.stage, stage)
    assert.equal(f.writes.length, 1)
  }
})
