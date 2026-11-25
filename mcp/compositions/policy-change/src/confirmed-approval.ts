import { matchesPolicyApprovalTask, pendingPolicyApproval, policyApprovalBinding, policyDispatchReady } from './approval-evidence.ts'

type Read = (operation: string, args: Record<string, unknown>) => Promise<any>
type Report = { stage: string; proceed: boolean; [key: string]: unknown }

/** 由已授权的组合运行调用。写入函数必须来自服务端受限审批连接，不能来自工具参数。 */
export async function confirmPolicyApproval(request: {
  taskId: string; task: unknown; serviceAccount: string; readWorkflow: Read; readPolicy: Read; approveOnce: Read;
  progress: (evidence: Record<string, unknown>) => void
}): Promise<Report> {
  const binding = policyApprovalBinding(request.task, request.taskId)
  const stop = (stage: string, message: string, evidence: Record<string, unknown> = {}): Report => ({ stage, message, proceed: false, ...evidence })
  if (!binding) return stop('approval-binding-unavailable', 'SOC 原任务没有可核对的审批流程关联，未发审批或下发')
  const { taskId, instanceId } = binding
  let approvalTask: { taskId: string; instanceId: string; nodeId: string }
  try {
    const [summary, related] = await Promise.all([
      request.readWorkflow('get_workflow_instance_approval_summary', { instanceId }),
      request.readPolicy('get_dispatch_task_by_workflow_tracking', { instanceId }),
    ])
    const pending = pendingPolicyApproval(summary, related, binding, request.serviceAccount)
    if (!pending) return stop('approval-binding-unavailable', '原流程没有唯一且与服务身份匹配的在办审批节点，未发审批或下发', { workflowInstanceId: instanceId })
    approvalTask = { taskId: pending, instanceId, nodeId: summary.currentNodeId }
    const detail = await request.readWorkflow('get_workflow_task_by_task_id', { taskId: pending })
    if (!matchesPolicyApprovalTask(detail, approvalTask, 'PENDING', request.serviceAccount)) {
      return stop('approval-binding-unavailable', '待办详情与原流程或指定服务身份不一致，未发审批或下发', { workflowInstanceId: instanceId })
    }
  } catch (error) {
    return stop('approval-discovery-failed', `SOC 原审批待办读取失败，未发审批或下发：${error instanceof Error ? error.message : '无有效回执'}`, { workflowInstanceId: instanceId })
  }
  const evidence = { workflowInstanceId: instanceId, approvalTaskId: approvalTask.taskId }
  request.progress({ taskId, ...evidence, approval: 'dispatching' })
  let dispatched = false
  try {
    await request.approveOnce('approve_workflow_task', { taskId: approvalTask.taskId,
      body: { comment: `平台已核验本次原生执行确认；策略下发任务 ${binding.taskNo}` } })
    dispatched = true
  } catch {
    // 审批没有上游幂等键，回执丢失时只读核对，不重发，不自动下发。
  }
  const observed = await Promise.allSettled([
    request.readWorkflow('get_workflow_task_by_task_id', { taskId: approvalTask.taskId }),
    request.readPolicy('get_dispatch_task_by_workflow_tracking', { instanceId }),
    request.readPolicy('get_admin_dispatch_task_by_id', { id: taskId }),
  ])
  const [workItem, relation, detail] = observed.map(result => result.status === 'fulfilled' ? result.value : undefined)
  const approved = matchesPolicyApprovalTask(workItem, approvalTask, 'APPROVED', request.serviceAccount)
  const facts = { ...evidence, approvalObserved: approved, ...(policyApprovalBinding(detail?.task, taskId)?.instanceId === instanceId ? { task: detail.task, detail } : {}) }
  if (!dispatched) return stop('approval-unknown', '审批回执不明，只回查原待办和原任务；未再次审批或下发', facts)
  if (!approved || !policyDispatchReady(relation, detail, binding)) return stop('approval-not-ready', '未同时取得原待办获批与原任务可执行证据，未发下发请求', facts)
  request.progress({ taskId, ...evidence, approval: 'approved' })
  return { ...facts, stage: 'approved', proceed: true }
}
