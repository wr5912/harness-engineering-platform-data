import { createHash } from 'node:crypto'
import { isIPv4 } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'

const OP = {
  probe: 'create_soc_asset_probe', identify: 'create_soc_discovery_identify',
  plan: 'create_soc_discovery_tasks', scope: 'get_soc_discovery_tasks_scope',
  start: 'start_soc_discovery_tasks', task: 'get_soc_discovery_tasks_by_task_id',
} as const
const CONNECTION = 'ai-soc-master'
const COUNTS = ['total', 'doneCount', 'adoptedCount', 'pendingCount', 'unreachableCount'] as const
const OBSERVED_COUNTS = [...COUNTS, 'scannedCount', 'discoveredCount', 'respondedCount', 'failedCount'] as const
const OBSERVED_TIMES = ['createdAt', 'queuedAt', 'startedAt', 'finishedAt', 'updatedAt', 'completedAt',
  'createTime', 'queueTime', 'startTime', 'startedTime', 'finishTime', 'updateTime', 'endTime', 'phaseStartedTime', 'discoveryFinishTime'] as const
const ID_FIELD = /^(?:id|.*(?:Id|ID)|task_id|finding_id|preview_task_id)$/u
const PRIVATE_FIELD = /password|passwd|secret|token|api.?key|credential|community|authorization|cookie|previewHash/iu
const MAX_HOSTS = 4096
const MAX_OBSERVE_MS = 25 * 60_000
const POLL_INTERVAL = 10_000

type Dict = Record<string, any>
type Input = { ranges: string; excluded_ranges?: string }
type Context = { runId: string; nodeId: string; signal: AbortSignal; shared: Dict; call<T>(fn: () => Promise<T>): Promise<T>; progress(value: Dict): void }
type Soc = ((connection: string, operation: string, args: Dict, signal: AbortSignal, expected: string) => Promise<any>) & {
  fingerprint(connection: string): string
}
type Interval = [number, number]
const object = (value: any): value is Dict => value !== null && typeof value === 'object' && !Array.isArray(value)
const sha256 = (value: any) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const id = (value: any): string | undefined => typeof value === 'string' && /^[1-9][0-9]{0,18}$/u.test(value)
  ? value : Number.isSafeInteger(value) && value > 0 ? String(value) : undefined
const taskIdOf = (value: unknown): string | undefined => typeof value === 'string' && /^[1-9][0-9]*$/u.test(value)
  ? value : id(value)
const ipValue = (ip: string) => ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0)

function normalize(raw: string, allowEmpty = false) {
  if (typeof raw !== 'string' || raw.length > 4096 || (!allowEmpty && !raw.trim())) throw new Error('请提供明确的 IPv4、CIDR 或起止范围')
  if (allowEmpty && !raw.trim()) return { text: '', bounds: [] as Interval[] }
  const tokens = [...new Set(raw.trim().replace(/(?<=\d)\s*(?:-|到|至)\s*(?=\d)/gu, '-').split(/[\s,，;；]+/u))]
  let count = 0
  const intervals: Interval[] = tokens.map(token => {
    let low: number, high: number
    if (isIPv4(token)) low = high = ipValue(token)
    else if (token.includes('/')) {
      const cidr = /^([^/]+)\/(0|[1-9]\d?)$/u.exec(token)
      if (!cidr || !isIPv4(cidr[1]) || Number(cidr[2]) > 32) throw new Error('IPv4 CIDR 无效')
      low = ipValue(cidr[1]); const size = 2 ** (32 - Number(cidr[2]))
      if (low % size !== 0) throw new Error('CIDR 未按网络地址对齐')
      high = low + size - 1
    } else {
      const parts = token.split('-')
      if (parts.length !== 2 || !parts.every(isIPv4)) throw new Error('起止范围缺少合法 IPv4 端点')
      low = ipValue(parts[0]); high = ipValue(parts[1])
      if (high < low) throw new Error('起止范围逆序')
    }
    count += high - low + 1
    if (count > MAX_HOSTS) throw new Error('单次范围最多 4096 个地址')
    return [low, high]
  })
  const bounds: Interval[] = []
  for (const [low, high] of intervals.sort((a, b) => a[0] - b[0])) {
    const last = bounds.at(-1)
    if (last && low <= last[1] + 1) last[1] = Math.max(last[1], high)
    else bounds.push([low, high])
  }
  return { text: tokens.join(','), bounds }
}

function scopeOf(input: Input) {
  const included = normalize(input.ranges), excluded = normalize(input.excluded_ranges ?? '', true)
  const count = (bounds: Interval[]) => bounds.reduce((sum, [low, high]) => sum + high - low + 1, 0)
  if (excluded.bounds.some(([low, high]) => !included.bounds.some(([first, last]) => low >= first && high <= last))) throw new Error('排除范围不完全属于纳入范围')
  const targetCount = count(included.bounds) - count(excluded.bounds)
  if (!targetCount) throw new Error('应用排除后没有目标地址')
  return { ranges: included.text, excluded_ranges: excluded.text, branch: isIPv4(included.text) ? 'single' : 'range',
    targetCount, included: included.bounds, excluded: excluded.bounds }
}

// 使用原生 MCP 文本回执的 JSON 源数值；不会从已经四舍五入的 Number 恢复 ID。
function parseSocJson(text: string): any {
  return JSON.parse(text, (key: string, value: any, context: { source?: string }) => {
    if (typeof value !== 'number' || (Number.isSafeInteger(value) && !ID_FIELD.test(key))) return value
    if (context.source && /^-?\d+$/u.test(context.source)) return context.source
    if (Number.isInteger(value) || !Number.isFinite(value)) throw new Error('SOC 整数无法无损读取')
    return value
  })
}

function safeFacts(value: any): any {
  if (Array.isArray(value)) return value.map(safeFacts)
  if (!object(value)) {
    if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) throw new Error('SOC 回执已丢失整数精度')
    return value
  }
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    if (PRIVATE_FIELD.test(key)) return []
    if (ID_FIELD.test(key) && id(item)) return [[key, id(item)]]
    if (/Json$/u.test(key) && typeof item === 'string') {
      try { return [[key, JSON.stringify(safeFacts(parseSocJson(item)))]] } catch { return [] }
    }
    return [[key, safeFacts(item)]]
  }))
}

class Refusal extends Error {
  readonly code: string
  constructor(code: string) { super(`SOC 业务拒绝（${code}）`); this.code = code }
}
class NotSent extends Error {}
class InvalidReply extends Error {}
function unwrap(reply: any): Dict {
  const contents = reply?.contents ?? reply?.content
  if (reply?.isError || reply?.ok === false) throw new InvalidReply('MCP 回执为错误；业务受理未确认')
  let value = reply
  if (Array.isArray(contents)) {
    if (contents.length !== 1 || typeof contents[0]?.text !== 'string') throw new InvalidReply('SOC 回执缺少唯一 JSON 正文')
    try { value = parseSocJson(contents[0].text) } catch { throw new InvalidReply('SOC JSON 无法无损解析') }
  } else if (reply?.structuredContent !== undefined) value = reply.structuredContent
  if (!object(value) || value.code === undefined) throw new InvalidReply('SOC 回执缺少业务状态')
  if (![0, 200, '0', '200'].includes(value.code)) {
    if (!/^\d{1,6}$/u.test(String(value.code))) throw new InvalidReply('SOC 回执业务码无效')
    throw new Refusal(String(value.code))
  }
  if (!object(value.data) || !Object.keys(value.data).length) throw new InvalidReply('SOC 回执缺少对象事实')
  return value.data
}

function identity(expected: string | undefined, ...values: any[]) {
  const supplied = values.filter(value => value !== undefined)
  return !!expected && supplied.length > 0 && supplied.every(value => taskIdOf(value) === expected)
}

function scopeMatches(value: Dict, expected: ReturnType<typeof scopeOf>) {
  try {
    const supplied = [value.includedRanges, value.ranges].filter(ranges => ranges !== undefined)
    return value.autoAdopt === false && supplied.length > 0 && supplied.every(ranges => normalize(ranges).text === expected.ranges)
      && normalize(value.excludedRanges ?? '', true).text === expected.excluded_ranges
  } catch { return false }
}

function asCoverage(task: Dict): Dict | undefined {
  let coverage = task.coverageJson
  if (typeof coverage === 'string') { try { coverage = parseSocJson(coverage) } catch { return undefined } }
  return object(coverage) ? coverage : undefined
}

function linked(task: any, taskId: string | undefined, previewTaskId: string, expected: ReturnType<typeof scopeOf>) {
  if (!identity(taskId, task?.id, task?.taskId)) return false
  const coverage = asCoverage(task)
  return !!coverage && identity(previewTaskId, coverage.previewTaskId) && scopeMatches(coverage, expected)
}

function observedTask(task: Dict, finalScope?: Dict) {
  const label = (value: unknown) => typeof value === 'string' && /^[a-z][a-z0-9_-]{0,39}$/iu.test(value) ? value : undefined
  const counts: Dict = {}, observed_times: Dict = {}
  const count = (key: string, value: unknown) => {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) counts[key] = value
  }
  for (const key of OBSERVED_COUNTS) count(key, task[key])
  const coverage = asCoverage(task)
  for (const key of ['scanTargetCount', 'managedSkipped']) {
    const observed = [task[key], coverage?.[key], finalScope?.[key]].filter(value => value !== undefined)
    if (observed.length && observed.every(value => value === observed[0])) count(key, observed[0])
  }
  for (const key of OBSERVED_TIMES) {
    const value = task[key]
    // 保留 SOC 时间原值（可无时区），不生成替代时间或推测单位。
    if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      || typeof value === 'string' && /^(?:\d{4}-\d{2}-\d{2})(?:[T ]\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?)?$/u.test(value)) observed_times[key] = value
  }
  return { status_observed: label(task.status), phase_observed: [task.phase, task.executionStage, task.stage].map(label).find(Boolean),
    ...(Object.keys(counts).length ? { counts } : {}), ...(Object.keys(observed_times).length ? { observed_times } : {}) }
}

function safeDependency(error: any): string {
  const status = Number.isInteger(error?.status) ? `；MCP调度状态=${error.status}` : ''
  const stage = ['discovery', 'invocation', 'configuration', 'decode'].includes(error?.stage) ? error.stage : 'invocation_or_decode'
  if (error instanceof Refusal || error instanceof NotSent) return error.message
  if (error instanceof InvalidReply) return `阶段=decode；${error.message}`
  return `阶段=${stage}${status}；${error?.name === 'TimeoutError' ? '超时' : '未取得可核对的 SOC 回执'}`
}

function fail(value: Dict, code: string, reason: string, status = 'failed') {
  return { ...value, outcome: status, code, reason }
}

export function create(soc: Soc) {
  // 同一运行的各回调共享此对象，哈希原文不进入 LFX 数据、进度或持久化快照。
  const previewHashes = new WeakMap<Dict, string>()
  const usedStages = new WeakMap<Dict, Set<string>>()
  function connection(config: Dict) {
    if (config.connections?.master !== CONNECTION) throw new Error('资产发现仅接受已登记的 SOC 主数据连接')
    return CONNECTION
  }
  const invoke = async (config: Dict, context: Context, operation: string, args: Dict) => {
    const source = connection(config)
    const expected = context.shared?.connection_fingerprints?.[source]
    if (!expected || soc.fingerprint(source) !== expected) throw new NotSent('SOC 连接目标已变化，禁止切换')
    if (context.signal.aborted) throw new NotSent('Run 已停止，未派发本步骤')
    if (operation !== OP.scope && operation !== OP.task) {
      const stages = usedStages.get(context.shared) ?? new Set<string>()
      if (stages.has(operation)) throw new NotSent('同一 Run 的此步骤已有派发记录；不重复派发')
      stages.add(operation)
      usedStages.set(context.shared, stages)
    }
    return unwrap(await context.call(() => soc(source, operation, args, context.signal, expected)))
  }
  // 只保存经核对的身份与证据摘要。意图在发出副作用前同步落入原生 Run；不会靠查询触发写入。
  const checkpoint = (context: Context, stage: string, evidence: Dict) => {
    context.progress.call({ ...context, nodeId: `${context.nodeId}/evidence-${stage}` },
      { status: 'completed', result: { stage, connection: CONNECTION, ...evidence } })
  }
  function unavailable(value: Dict, operation: string, error: unknown) {
    const code = error instanceof Refusal ? 'soc_rejected' : error instanceof NotSent ? 'not_sent' : 'acceptance_unknown'
    return fail(value, code, `连接=${CONNECTION}；操作=${operation}；${safeDependency(error)}；不重发`, code === 'acceptance_unknown' ? 'unknown' : 'failed')
  }
  return {
    inputSchema: { type: 'object', properties: { ranges: { type: 'string', minLength: 1 }, excluded_ranges: { type: 'string' } }, required: ['ranges'], additionalProperties: false },
    outputSchema: { type: 'object', required: ['ranges', 'status', 'complete', 'facts'], properties: {
      ranges: { type: 'string' }, status: { type: 'string' }, complete: { type: 'boolean' }, facts: { type: 'object' },
      summary: { type: 'object' },
    } },
    connections: (config: Dict) => [connection(config)],
    prepare(input: Input, config: Dict, signal: AbortSignal) {
      signal.throwIfAborted()
      const { ranges, excluded_ranges, targetCount } = scopeOf(input)
      const source = connection(config)
      return { scope: { count: targetCount, requested: { ranges, excluded_ranges } }, connection_fingerprints: { [source]: soc.fingerprint(source) } }
    },
    components: {
      route(input: Input, _config: Dict, context: Context) {
        const expected = scopeOf(input)
        const requested = context.shared?.scope?.requested
        if (expected.ranges !== requested?.ranges || expected.excluded_ranges !== requested?.excluded_ranges) throw new Error('流程范围与 Run 准备阶段记录的范围不符')
        return { ...expected, facts: expected.branch === 'single' ? { ip: expected.ranges, connectivity: null, identification: null } : { task: null, findings: null } }
      },
      async probe(value: Dict, config: Dict, context: Context) {
        checkpoint(context, 'probe-intent', { operation: OP.probe })
        try {
          const reply = await invoke(config, context, OP.probe, { ip: value.ranges, mode: 'hybrid' })
          if (reply.ip !== undefined && reply.ip !== value.ranges) return fail(value, 'target_mismatch', '连通性回执 IP 与原目标不符')
          checkpoint(context, 'probe', { receipt_sha256: sha256(reply) })
          return { ...value, facts: { ...value.facts, connectivity: safeFacts(reply) } }
        } catch (error) { return unavailable(value, OP.probe, error) }
      },
      async identify(value: Dict, config: Dict, context: Context) {
        if (value.outcome) return value
        checkpoint(context, 'identify-intent', { operation: OP.identify })
        try {
          const reply = await invoke(config, context, OP.identify, { ip: value.ranges })
          if (reply.ip !== undefined && reply.ip !== value.ranges) return fail(value, 'target_mismatch', '识别回执 IP 与原目标不符')
          checkpoint(context, 'identify', { receipt_sha256: sha256(reply) })
          return { ...value, outcome: 'completed', facts: { ...value.facts, identification: safeFacts(reply) } }
        } catch (error) { return unavailable(value, OP.identify, error) }
      },
      async plan(value: Dict, config: Dict, context: Context) {
        checkpoint(context, 'prepare-intent', { operation: OP.plan, autoAdopt: false })
        try {
          const reply = await invoke(config, context, OP.plan, { includedRanges: value.ranges,
            ...(value.excluded_ranges ? { excludedRanges: value.excluded_ranges } : {}), autoAdopt: false })
          const taskId = taskIdOf(reply.taskId ?? reply.id ?? reply.task?.taskId ?? reply.task?.id)
          if (!identity(taskId, reply.taskId, reply.id, reply.task?.taskId, reply.task?.id)) return fail(value, 'acceptance_unknown', '准备回执缺少一致的预览任务号；不重发', 'unknown')
          checkpoint(context, 'prepared', { previewTaskId: taskId, receipt_sha256: sha256(reply) })
          if (reply.stage !== 'preview' || !scopeMatches(reply, value as ReturnType<typeof scopeOf>) || typeof reply.previewHash !== 'string' || !reply.previewHash) {
            return fail({ ...value, previewTaskId: taskId }, 'prepare_mismatch', '准备回执不含一致的预览范围、哈希和 autoAdopt；未启动')
          }
          previewHashes.set(context.shared, reply.previewHash)
          return { ...value, previewTaskId: taskId }
        } catch (error) { return unavailable(value, OP.plan, error) }
      },
      async verify(value: Dict, config: Dict, context: Context) {
        if (value.outcome) return value
        try {
          const scope = await invoke(config, context, OP.scope, { taskId: value.previewTaskId })
          const expectedHash = previewHashes.get(context.shared)
          const valid = identity(value.previewTaskId, scope.taskId, scope.id) && scopeMatches(scope, value as ReturnType<typeof scopeOf>)
            && scope.stage === 'preview' && scope.canStart === true && scope.requiresConfirmation === true
            && !!expectedHash && scope.previewHash === expectedHash
          checkpoint(context, 'scope', { previewTaskId: value.previewTaskId, verified: valid, receipt_sha256: sha256(scope) })
          if (!valid) return fail(value, 'scope_mismatch', '原准备或 scope 的对象、范围、排除、哈希或 autoAdopt 不一致；未启动')
          return { ...value, scopeVerified: true }
        } catch (error) { return fail(value, 'scope_unavailable', `连接=${CONNECTION}；操作=${OP.scope}；${safeDependency(error)}；未启动`) }
      },
      async start(value: Dict, config: Dict, context: Context) {
        if (value.outcome) return value
        const previewHash = previewHashes.get(context.shared)
        if (!value.scopeVerified || !previewHash) return fail(value, 'scope_unavailable', '缺少原 Run 已核对的预览证据；不启动')
        // 消费本次经核对的启动材料，进程内重复节点不能再派发。
        previewHashes.delete(context.shared)
        const base = value
        checkpoint(context, 'start-intent', { operation: OP.start, previewTaskId: base.previewTaskId })
        try {
          const reply = await invoke(config, context, OP.start, { taskId: base.previewTaskId, body: { previewHash } })
          const taskId = taskIdOf(reply.taskId)
          if (!linked(reply.task, taskId, base.previewTaskId, base as ReturnType<typeof scopeOf>)) {
            // 无可信 execution 链接时不能相信回执给出的另一个 ID；只回查原 preview。
            return { ...base, startUnknown: true }
          }
          checkpoint(context, 'started', { previewTaskId: base.previewTaskId, taskId, receipt_sha256: sha256(reply) })
          return { ...base, taskId }
        } catch (error) {
          return error instanceof Refusal || error instanceof NotSent ? unavailable(base, OP.start, error)
            : { ...base, startUnknown: true, startDiagnostic: safeDependency(error) }
        }
      },
      async observe(value: Dict, config: Dict, context: Context) {
        if (value.outcome) return value
        const expected = value as ReturnType<typeof scopeOf>
        const taskId = value.taskId ?? value.previewTaskId
        let lastReadError: string | undefined
        const end = performance.now() + MAX_OBSERVE_MS
        let confirmed = Boolean(value.taskId)
        const canWait = () => confirmed && performance.now() + POLL_INTERVAL < end
        while (performance.now() < end) {
          context.signal.throwIfAborted()
          let reply: Dict
          try { reply = await invoke(config, context, OP.task, { taskId }) }
          catch (error) {
            lastReadError = safeDependency(error)
            if (confirmed && error instanceof Refusal && error.code === '404') {
              return fail({ ...value, taskId }, 'task_not_found', `连接=${CONNECTION}；阶段=observe；操作=${OP.task}；${lastReadError}；原执行终态不能确认，不重发`, 'unknown')
            }
            if (canWait() && !(error instanceof Refusal) && !(error instanceof NotSent)) {
              await delay(POLL_INTERVAL, undefined, { signal: context.signal }); continue
            }
            break
          }
          const task = reply.task
          const matches = (reply.taskId === undefined || identity(taskId, reply.taskId)) && linked(task, taskId, value.previewTaskId, expected)
          const knownStatus = ['running', 'done', 'failed'].includes(task?.status)
          if (!matches || !confirmed && !knownStatus) {
            return !confirmed
              ? fail(value, 'acceptance_unknown', '启动后仅回查原预览 ID；没有可验证的执行关联，不猜测任务号、不重发', 'unknown')
              : fail(value, 'task_mismatch', '执行回执的任务号、原预览、范围、排除或 autoAdopt 不符')
          }
          const observedIds = { previewTaskId: value.previewTaskId, taskId }
          if (!confirmed) {
            checkpoint(context, 'recovered', { ...observedIds, receipt_sha256: sha256(reply) })
            confirmed = true
          }
          lastReadError = undefined
          if (!knownStatus || task.status === 'running') {
            const observed = observedTask(task)
            checkpoint(context, observed.phase_observed === 'queued' ? 'queued' : 'observe', { ...observedIds, ...observed })
            const partial = { ...value, taskId, facts: { task: safeFacts(task), findings: null } }
            if (!knownStatus) return fail(partial, 'task_status_unknown',
              `连接=${CONNECTION}；阶段=observe；操作=${OP.task}；原执行状态无法确认，不重发`, 'unknown')
            if (canWait()) { await delay(POLL_INTERVAL, undefined, { signal: context.signal }); continue }
            return fail(partial, 'terminal_not_confirmed', '执行仍在运行；没有终态候选，不重发', 'unknown')
          }
          // 终态再次检查原预览范围。即使结果对象正确，来源 scope 也不能被替换。
          let finalScope: Dict
          try { finalScope = await invoke(config, context, OP.scope, { taskId: value.previewTaskId }) }
          catch (error) { return fail({ ...value, taskId }, 'scope_unavailable', `终态预览 scope 不可核对；${safeDependency(error)}`) }
          if (!identity(value.previewTaskId, finalScope.taskId, finalScope.id) || !scopeMatches(finalScope, expected)) return fail({ ...value, taskId }, 'scope_mismatch', '终态预览 scope 发生变化，禁止使用候选')
          const rows = Array.isArray(reply.findings) ? reply.findings : null
          const hostIn = (ip: any, ranges: Interval[]) => typeof ip === 'string' && isIPv4(ip) && ranges.some(([first, last]) => ipValue(ip) >= first && ipValue(ip) <= last)
          const ids = rows?.map((row: any) => id(row?.findingId ?? row?.id)) ?? []
          if (rows?.some((row: any) => !object(row) || !hostIn(row.ip, expected.included) || hostIn(row.ip, expected.excluded)
            || (row.taskId !== undefined && !identity(taskId, row.taskId)) || (row.findingId !== undefined && row.id !== undefined && id(row.findingId) !== id(row.id)))) {
            return fail({ ...value, taskId }, 'finding_mismatch', '回执含非授权范围、排除项或与原执行不一致的记录，禁止使用候选')
          }
          checkpoint(context, 'terminal', { ...observedIds, ...observedTask(task, finalScope),
            receipt_sha256: sha256(reply), scope_sha256: sha256(finalScope) })
          const observed = { ...value, taskId, facts: { task: safeFacts(task), findings: safeFacts(rows) } }
          const missing = COUNTS.filter(key => !Number.isSafeInteger(task[key]) || task[key] < 0)
          if (task.status === 'failed') return fail(observed, 'soc_task_failed', 'SOC 原执行任务返回 failed')
          if (missing.length || task.doneCount !== task.total || !rows || ids.some(item => !item) || new Set(ids).size !== ids.length) {
            return fail(observed, 'incomplete_result', `未通过终态完整性核对${missing.length ? `；缺少有效计数：${missing.join(', ')}` : ''}；不能按空结果或完整候选使用`, 'incomplete')
          }
          return { ...observed, outcome: 'completed', reason: '保留 SOC 回执中的全部记录；未核实 SOC 是否对候选集合截断或分页' }
        }
        return fail(value, value.startUnknown ? 'acceptance_unknown' : 'terminal_not_confirmed',
          `连接=${CONNECTION}；操作=${OP.task}；${lastReadError ?? value.startDiagnostic ?? '原执行终态未取得'}；只允许查原任务，不重发`, 'unknown')
      },
      result(value: Dict) {
        return { status: value.outcome ?? 'unknown', complete: value.outcome === 'completed',
          summary: { ...(value.reason || value.outcome !== 'completed' ? { reason: value.reason ?? '未取得完整终态' } : {}),
            ...(value.code ? { code: value.code } : {}),
            ...(value.taskId ? { taskId: value.taskId } : {}), ...(value.previewTaskId ? { previewTaskId: value.previewTaskId } : {}) },
          facts: value.facts, ranges: value.ranges, excluded_ranges: value.excluded_ranges,
          ...(value.taskId ? { taskId: value.taskId } : {}), ...(value.previewTaskId ? { previewTaskId: value.previewTaskId } : {}) }
      },
    },
    artifacts(result: Dict, context?: Pick<Context, 'runId'>) {
      if (!context || result.run_id !== context.runId) throw new Error('产物必须属于同一个原生 Run')
      const { ranges, excluded_ranges, taskId, previewTaskId, facts, complete, status, summary } = result
      return [{ id: 'discovery', filename: 'discovery.json', contentType: 'application/json', body: JSON.stringify({ schema_version: 'asset-discovery/v1',
        run_id: context.runId, ranges, excluded_ranges, autoAdopt: false, ...(taskId ? { taskId } : {}), ...(previewTaskId ? { previewTaskId } : {}), facts,
        completion: { status, complete, gap: summary?.reason ?? null, ...(summary?.code ? { code: summary.code } : {}) } }) }]
    },
  }
}
