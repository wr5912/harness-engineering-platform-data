import { matchesPolicyApprovalTask, pendingPolicyApproval, policyApprovalBinding, policyDispatchReady } from './approval-evidence.ts'

type Read = (operation: string, args: Record<string, unknown>) => Promise<any>
export type ApproveOnce = (operation: 'approve_workflow_task', args: { taskId: string; body: { comment: string } }) => Promise<{ accepted: boolean } | undefined>
type Report = { stage: string; proceed: boolean; [key: string]: unknown }

/** 解析 SOC 工作流业务回执；MCP 或 HTTP 层成功以及裸业务码都不等于审批被接受。 */
export function policyApprovalReceipt(response: any): { accepted: boolean } | undefined {
  if (!response || typeof response !== 'object' || Array.isArray(response) || response.isError === true || response.ok === false) return
  // 工作流 OpenAPI 的 ResultVoid：整数 code、布尔 success。缺字段或矛盾时不猜测。
  const classify = (body: any) => {
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Number.isInteger(body.code)) return
    if (body.code === 200 && body.success === true) return true
    if (body.code >= 400 && body.code < 500 && body.success === false) return false
  }
  const { structuredContent, content, contents } = response
  if (content !== undefined && contents !== undefined) return
  const parts = contents ?? content
  if (parts !== undefined) {
    if (!Array.isArray(parts) || parts.length !== 1 || typeof parts[0]?.text !== 'string') return
    let decision: boolean | undefined
    try { decision = classify(JSON.parse(parts[0].text)) } catch { return }
    if (decision === undefined || structuredContent !== undefined && classify(structuredContent) !== decision) return
    return { accepted: decision }
  }
  const decision = classify(structuredContent ?? response)
  if (decision !== undefined) return { accepted: decision }
}

/** 核对 SOC 原任务和唯一待办后，才通过业务连接发起一次审批。 */
export async function confirmPolicyApproval(request: {
  taskId: string; task: unknown; serviceAccount: string; readWorkflow: Read; readPolicy: Read; approveOnce: ApproveOnce;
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
  let outcome: 'unknown' | 'rejected' | 'accepted' = 'unknown'
  try {
    const receipt = await request.approveOnce('approve_workflow_task', { taskId: approvalTask.taskId,
      body: { comment: `策略变更编排办理原待办；策略下发任务 ${binding.taskNo}` } })
    if (receipt?.accepted === true) outcome = 'accepted'
    else if (receipt?.accepted === false) outcome = 'rejected'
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
  if (outcome === 'unknown') return stop('approval-unknown', '审批回执不明，只回查原待办和原任务；未再次审批或下发', facts)
  if (outcome === 'rejected') return stop('approval-rejected', 'SOC 未接受本次审批请求，只回查原待办和原任务；未下发', facts)
  if (!approved || !policyDispatchReady(relation, detail, binding)) return stop('approval-not-ready', '未同时取得原待办获批与原任务可执行证据，未发下发请求', facts)
  request.progress({ taskId, ...evidence, approval: 'approved' })
  return { ...facts, stage: 'approved', proceed: true }
}
