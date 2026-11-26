const object = (value: unknown): value is Record<string, any> =>
  !!value && typeof value === 'object' && !Array.isArray(value)
const identifier = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value)

export type PolicyApprovalBinding = { taskId: string; taskNo: string; instanceId: string }

export function policyApprovalBinding(task: unknown, originalTaskId: string): PolicyApprovalBinding | undefined {
  if (!object(task) || !/^\d+$/.test(originalTaskId) || String(task.id) !== originalTaskId || !identifier(task.taskNo)
      || !identifier(task.workflowInstanceId)) return
  return { taskId: originalTaskId, taskNo: task.taskNo, instanceId: task.workflowInstanceId }
}

/** 只从已回读的 SOC 事实解析待办；本模块不授予执行权限，也不发请求。 */
export function pendingPolicyApproval(summary: unknown, relation: unknown, binding: { taskId: string; taskNo: string; instanceId: string }, serviceAccount: string): string | undefined {
  if (!identifier(binding.taskId) || !identifier(binding.taskNo) || !identifier(binding.instanceId) || !identifier(serviceAccount)) return
  if (!object(relation) || String(relation.id) !== binding.taskId || relation.taskNo !== binding.taskNo
      || relation.workflowInstanceId !== binding.instanceId || relation.status !== 'PENDING_APPROVAL'
      || relation.executeAfterApproval !== false || relation.autoState !== 'NONE' || relation.executedAt !== null) return
  if (!object(summary) || summary.instanceId !== binding.instanceId || summary.ticketTypeCode !== 'POLICY_DISPATCH'
      || summary.status !== 'RUNNING' || summary.initiator !== serviceAccount
      || !Array.isArray(summary.activeNodes) || summary.activeNodes.length !== 1
      || !Array.isArray(summary.currentNodes) || summary.currentNodes.length !== 1
      || !Array.isArray(summary.handledNodes) || summary.handledNodes.length !== 0) return
  const [node] = summary.activeNodes, [pending] = summary.currentNodes
  if (!object(node) || !object(pending) || !identifier(node.nodeId) || summary.currentNodeId !== node.nodeId
      || node.nodeType !== 'approval-task' || node.status !== 'PENDING' || pending.status !== 'PENDING'
      || node.nodeName !== pending.nodeName || !identifier(pending.taskId)) return
  // 候选资格只用于匹配，实际审批权限仍由 SOC 校验。候选列表截断时不推断。
  const eligible = pending.assignee === serviceAccount || (pending.assignee === null && pending.candidatesTruncated === false
    && Array.isArray(pending.candidateUsers) && pending.candidateUsers.includes(serviceAccount))
  return eligible ? pending.taskId : undefined
}

/** 核对精确待办详情；审批成功还必须回读同一节点和实际办理人。 */
export function matchesPolicyApprovalTask(task: unknown, expected: { taskId: string; instanceId: string; nodeId: string }, status: 'PENDING' | 'APPROVED', serviceAccount: string): boolean {
  if (!object(task) || !identifier(expected.taskId) || !identifier(expected.instanceId) || !identifier(expected.nodeId)
      || !identifier(serviceAccount) || task.taskId !== expected.taskId || task.instanceId !== expected.instanceId
      || task.nodeId !== expected.nodeId || task.nodeType !== 'approval-task' || task.status !== status) return false
  return status === 'PENDING'
    ? (task.assignee === null || task.assignee === serviceAccount) && task.endTime === null
    : task.assignee === serviceAccount && typeof task.endTime === 'string' && task.endTime.length > 0
}

export function policyDispatchReady(relation: unknown, detail: unknown, binding: { taskId: string; taskNo: string; instanceId: string }): boolean {
  if (!identifier(binding.taskId) || !identifier(binding.taskNo) || !identifier(binding.instanceId) || !object(relation) || !object(detail) || !object(detail.task)) return false
  const task = detail.task
  const same = (value: Record<string, any>) => String(value.id) === binding.taskId && value.taskNo === binding.taskNo && value.workflowInstanceId === binding.instanceId
  return same(relation) && same(task) && ['APPROVED', 'READY'].includes(relation.status) && task.status === relation.status
    && relation.executeAfterApproval === false && relation.autoState === 'NONE'
    && typeof task.approvedAt === 'string' && task.approvedAt.length > 0 && relation.approvedAt === task.approvedAt
    && relation.executedAt === null && task.executedAt === null && task.finishedAt === null
    && Array.isArray(detail.deviceRuns) && detail.deviceRuns.length === 0
}

/** OPNsense 的真实执行证据，不以 SUCCESS、命令计划或单独的 UUID 代替回读。 */
export function opnsenseAclReadback(detail: unknown, taskId: string, deviceId: string): { changeId: string; deviceRunId: string; ruleUuid: string } | undefined {
  if (!object(detail) || !object(detail.task) || !identifier(taskId) || !identifier(deviceId)
      || String(detail.task.id) !== taskId || detail.task.status !== 'SUCCESS'
      || detail.task.deviceCount !== 1 || detail.task.changeCount !== 1 || detail.task.successDeviceCount !== 1 || detail.task.failedDeviceCount !== 0
      || !Array.isArray(detail.changes) || detail.changes.length !== 1
      || !Array.isArray(detail.deviceRuns) || detail.deviceRuns.length !== 1) return
  const [change] = detail.changes, [deviceRun] = detail.deviceRuns
  if (!object(change) || !object(deviceRun) || typeof change.id !== 'number' && typeof change.id !== 'string'
      || !identifier(String(change.id)) || typeof deviceRun.id !== 'number' && typeof deviceRun.id !== 'string'
      || !identifier(String(deviceRun.id)) || String(change.taskId) !== taskId || String(deviceRun.taskId) !== taskId
      || change.deviceId !== deviceId || deviceRun.deviceId !== deviceId || change.vendor !== 'opnsense'
      || change.configKind !== 'ACL' || change.operation !== 'ADD' || change.status !== 'APPLIED'
      || deviceRun.status !== 'SUCCESS' || deviceRun.channel !== 'opnsense-filter'
      || typeof deviceRun.sshTranscript !== 'string' || typeof change.renderedRollbackCommands !== 'string') return
  let proof: unknown
  try { proof = JSON.parse(change.renderedRollbackCommands) } catch { return }
  if (!object(proof) || proof.type !== 'opnsense-template-execution-v1' || proof.phase !== 'VERIFIED'
      || typeof proof.uuid !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(proof.uuid)
      || proof.uuid !== change.targetExternalId || !object(proof.effectiveRule)) return
  const lines = deviceRun.sshTranscript.split(/\r?\n/)
  if (lines[0] !== `=== change#${change.id} ADD ===` || !lines.includes('[template] 配置与运行态回读通过')) return
  return { changeId: String(change.id), deviceRunId: String(deviceRun.id), ruleUuid: proof.uuid }
}
