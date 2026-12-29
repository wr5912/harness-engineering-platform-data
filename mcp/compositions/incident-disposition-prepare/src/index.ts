import { isIP } from 'node:net'
import { api, data, prepare, rows, type Soc } from '@harness-platform/security-operations/action-api.ts'

type Input = { incidentId: string; expectedJudgementId?: string; expectedEvidenceVersion?: number }
const text = (s: unknown) => typeof s === 'string' && s.trim().length > 0
const idle = { status: 'not_requested', actions: [] }
function stop(incidentId: string, state: string, reason: string) {
  return { incidentId, state, reason, recommended_actions: [], hostTargets: [], deviceTargets: [], capabilities: idle, gaps: [reason] }
}

// 仅匹配事件明确引用的那一条正式记录；不按列表顺序选择，不传回取证正文。
function basis(row: any, history: any[]) {
  const { incidentId, judgementId, evidenceVersion } = row
  if (!judgementId) return history.length ? stop(incidentId, 'mismatch', '仍有历史研判，不能认定从未研判')
    : stop(incidentId, 'never_started', '事件尚未研判')
  const matches = history.filter(r => r?.judgementId === judgementId)
  const r = matches[0]
  if (matches.length !== 1 || r.incidentId !== incidentId || r.status !== 'DONE' || r.basedOnEvidenceVersion !== evidenceVersion ||
      !text(r.verdict) || r.verdict !== row.judgeVerdict || r.validationStatus !== row.judgeValidationStatus) {
    return stop(incidentId, 'mismatch', '正式记录缺失或与事件不一致')
  }
  const run = typeof r.resultJson === 'string' ? JSON.parse(r.resultJson) : r.resultJson
  const fast = r.route === 'fast_classification'
  const allowed = fast ? ['not_applicable_fast_classification'] : ['passed', 'passed_with_warnings']
  if (run?.incident_id !== incidentId || run.judgement_id !== judgementId || !text(r.runId) || run.run_id !== r.runId ||
      run.status !== 'completed' || run.route !== r.route || (!fast && run.route !== 'five_source') ||
      !allowed.includes(r.validationStatus) || run.validation?.status !== r.validationStatus || !text(run.result?.verdict)) {
    return stop(incidentId, 'mismatch', '研判内容或校验结果不一致')
  }
  const actions = run.result.recommended_actions
  const result = { incidentId, judgementId, evidenceVersion, runId: r.runId, verdict: run.result.verdict,
    affectedAssetId: row.affectedAssetId, sourceIp: row.sourceIp, targetIp: row.targetIp, capabilities: idle, gaps: [], hostTargets: [], deviceTargets: [] }
  if (fast && (actions === undefined || Array.isArray(actions) && !actions.length)) return { ...result, state: 'fast', recommended_actions: [] }
  if (!Array.isArray(actions) || actions.some(a => !text(a?.action))) {
    return stop(incidentId, 'unavailable', '原始处置建议缺失或格式异常')
  }
  return { ...result, state: actions.length ? 'ready' : 'empty', recommended_actions: actions }
}

// 只分类，不把上游报文、请求参数或凭据带入 gaps。拒绝、取消和数据错误优先于瞬时信号。
function failure(error: any, signal: AbortSignal) {
  signal.throwIfAborted()
  const detail = [error?.name, error?.status, error?.statusCode, error?.code, error?.cause?.code, error?.message].join(' ')
  if (/AbortError|ABORT_ERR|aborted|cancel(?:led|ed)|取消/i.test(detail)) throw error
  if (/\b(?:401|403)\b|unauthori[sz]ed|forbidden|authenticat|access denied|permission denied|invalid token|鉴权|认证|权限|无权|未授权|拒绝访问|未登录|登录过期/i.test(detail)) return '鉴权或授权失败'
  if (/SyntaxError|schema|格式|结构|缺少列表|数据不完整|invalid json|malformed|parse error/i.test(detail)) return '返回结构异常'
  if (/\b(?:408|504)\b|timed?\s*out|ETIMEDOUT|超时/i.test(detail)) return '请求超时'
  if (/\b429\b|too many requests|限流/i.test(detail)) return '请求限流'
  if (/\b50[23]\b|ECONNRESET|EAI_AGAIN|fetch failed|bad gateway|service unavailable/i.test(detail)) return '临时服务异常'
  return '读取失败'
}

// 仅限本组合三项必要读取；关闭公共层重试，避免乘法放大。失败只携带分类。
async function readOnceMore(signal: AbortSignal, read: () => Promise<any>) {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted()
    try { return await read() } catch (error) {
      const reason = failure(error, signal)
      if (!attempt && ['请求超时', '请求限流', '临时服务异常'].includes(reason)) continue
      throw new ReadFailure(reason + (attempt ? '，已重试一次' : ''))
    }
  }
}
class ReadFailure extends Error {}
function detail(error: unknown, signal: AbortSignal) {
  return error instanceof ReadFailure ? error.message : failure(error, signal)
}

const id = (v: unknown) => (typeof v === 'string' || typeof v === 'number') && /^[1-9]\d*$/.test(String(v)) && Number.isSafeInteger(Number(v)) ? Number(v) : null
const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' ? v : null
function ledger(row: any) {
  const primary = Array.isArray(row.ips) ? row.ips.filter((ip: any) => ip?.isPrimary === 1) : []
  const primaryConflict = primary.some((p: any) => text(p.ip) && text(row.ip) && p.ip !== row.ip)
  const ipConflict = primaryConflict || (Array.isArray(row.wazuhIpConflicts) ? row.wazuhIpConflicts.length > 0 : null)
  return { assetId: scalar(row.assetId), hostname: scalar(row.hostname), ip: scalar(row.ip),
    mac: primary.length === 1 ? scalar(primary[0].mac) : null, ipConflict }
}
function link(row: any) {
  const o = row.observation
  return { identityStatus: scalar(row.identityStatus), assetId: scalar(row.assetId), revision: scalar(row.revision),
    observation: o && typeof o === 'object' && !Array.isArray(o) ? { sourceRef: scalar(o.sourceRef), ip: scalar(o.ip),
      hostname: scalar(o.hostname), mac: scalar(o.mac) } : null }
}

type Call = ReturnType<typeof api>
type Target = { status: 'resolved'; assetId: number; ip: string; source: string; ledger?: ReturnType<typeof ledger>; deviceId?: string } | { status: 'blocked'; reason: string }
const blocked = (reason: string) => ({ status: 'blocked' as const, reason })
const validIp = (ip: unknown): ip is string => typeof ip === 'string' && !ip.includes('%') && isIP(ip) !== 0

// 结构化目标默认查来源，不按处置名称放行。排除人工调查和仅作为参数的地址，分句不产生可执行指令。
const readOnly = /无需|不(?:要|应|得|必|宜|建议|执行)|暂不|禁止|暂缓|避免|人工|手工|核对|核查|核实|检查|查看|评估|调查|排查|是否|分析|记录|状态|日志|证据保全|保全证据|监控|监测|观察|查询|审计|审查|复核|研判|提取证据/u
const traffic = /攻击源|(?:封禁|解封|阻断|拦截|阻止|拉黑).*(?:IP|地址|通信|流量|来源|源端|\d+\.)|(?:来源|源\s*IP|目的\s*IP).*(?:封禁|阻断|拦截)|(?:host-)?(?:un)?block-ip|扫描|trigger-scan/iu
function needsHost({ action, target }: any, event: any, actions: any[]) {
  const matches = actions.filter(a => offersHost(a, target, event.affectedAssetId))
  const managed = matches.length > 0
  // 明确指定了受管主机且另有待封禁地址时，按绑定终端核实；不能把操作数反推成终端。
  if (matches.some(a => [a.actionKey, a.name].includes(action.trim()) && validIp(a.boundParams.src_ip) &&
      boundHost(a)?.host.ip !== a.boundParams.src_ip)) return true
  if (target.ip && target.ip === event.sourceIp && target.ip !== event.targetIp && !id(target.asset_id) && !managed) return false
  if (actions.some(a => !a.actionKey.startsWith('host-') && [a.actionKey, a.name].includes(action.trim()))) return false
  const parts = action.split(/[，,。；;、\n]|然后|并且|并|再/u).filter(text)
  return parts.some((part: string) => !traffic.test(part) && (managed || !readOnly.test(part) && !/^(?:取消|撤销)(?!实名登[录陆])/u.test(part.trim())))
}

// SOC 独立可选项只补查其绑定的被管终端；执行设备编号不代表受管主机。
function boundHost(a: any) {
  if (a.executable !== 'READY' || !a.actionKey.startsWith('host-') || a.blockedReason || a.missingParams?.length || !Array.isArray(a.targets)) return
  const agentId = a.boundParams?.agentId
  const deviceId = a.resolvedTarget?.value ?? (a.targets.length === 1 ? a.targets[0]?.value : undefined)
  if (!text(agentId) || !text(deviceId) || a.resolvedTarget && a.resolvedTarget.mode !== 'device') return
  const devices = a.targets.filter((t: any) => t?.mode === 'device' && t.value === deviceId)
  if (devices.length !== 1 || !Array.isArray(a.agents)) return
  const hosts = a.agents.filter((h: any) => h?.deviceId === deviceId && h.agentId === agentId)
  if (hosts.length === 1) return { deviceId, agentId, device: devices[0], host: hosts[0] }
}
const disabled = (v: any) => v.blocked || v.blockedReason || v.enabled === false || v.executable === false || v.executable === 'BLOCKED' || v.status === 'BLOCKED'
function offersHost(action: any, target: any, affectedAssetId: unknown) {
  const binding = boundHost(action)
  if (!binding) return false
  const { device, host } = binding
  if ([action, device, host].some(disabled)) return false
  const managedId = id(host.managedAssetId ?? device.managedAssetId)
  if (target.asset_id != null && managedId && id(target.asset_id) !== managedId) return false
  if (target.ip != null) return target.ip === host.ip
  return !!id(target.asset_id) && id(target.asset_id) === (managedId ?? id(affectedAssetId))
}

// 非主机动作以原建议的对象校验参数适配性，真正查来源的只允许是 targets 中唯一选定的执行设备。
function executionDevice(a: any, advice: any[]) {
  if (a.actionKey.startsWith('host-') || a.executable !== 'READY' || disabled(a) || a.missingParams?.length ||
      (a.execKind != null && a.execKind !== '' && a.execKind !== 'DEVICE_DISPATCH') || !Array.isArray(a.targets)) return
  const params = a.boundParams
  if (!params || Array.isArray(params) || typeof params !== 'object' || params.agentId || 'deviceId' in params || 'dispatchId' in params ||
      Object.values(params).some(v => v == null || v === '')) return
  const selected = a.resolvedTarget
  if (selected && (selected.mode !== 'device' || disabled(selected))) return
  const deviceId = selected ? selected.value : a.targets.length === 1 ? a.targets[0]?.value : undefined
  if (!text(deviceId)) return
  const devices = a.targets.filter((t: any) => t?.mode === 'device' && t.value === deviceId)
  if (devices.length !== 1 || disabled(devices[0])) return
  const device = devices[0]
  if (!advice.some(({ action, target }) => {
    if (!target || typeof target !== 'object' || Array.isArray(target)) return false
    const instruction = action.trim()
    if (readOnly.test(instruction) || ![a.actionKey, a.name].includes(instruction)) return false
    // 设备本身也可作为建议目标（如接口操作）；地址参数只用于确认范围，不用于查询执行点。
    const operands = [params.src_ip, params.ip, params.dst_ip, params.targetIp].filter(validIp)
    if (operands.length) return operands.includes(target.ip) &&
      (target.port == null || [params.dst_port, params.destinationPort, params.port].includes(target.port))
    return validIp(target.ip) && device.ip === target.ip || !!id(target.asset_id) && id(target.asset_id) === id(device.assetId)
  })) return
  return device
}

// 缓存限本次处置准备，重复目标共享同一查询（含失败），复核时重新读取。
function assets(call: Call, signal: AbortSignal) {
  const details = new Map<number, Promise<any>>()
  const lists = new Map<string, Promise<any>>()
  function byId(assetId: number) {
    signal.throwIfAborted()
    if (!details.has(assetId)) details.set(assetId, call('master', 'get_soc_asset_by_asset_id', { assetId }, false)
      .then(reply => 'data' in reply ? reply.data : reply))
    return details.get(assetId)!
  }
  async function search(ip: string) {
    const seen = new Set<number>()
    let total: number | undefined, match: any
    for (let pageNum = 1; ; pageNum++) {
      signal.throwIfAborted()
      const reply = await call('master', 'list_soc_asset', { ip, pageNum, pageSize: 100 }, false)
      const page = rows(reply), body = data(reply), count = reply.total ?? body.total
      if (!Number.isSafeInteger(count) || count < 0 || (total != null && total !== count) ||
          [body, reply].some(v => v.total != null && v.total !== count || v.pageNum != null && v.pageNum !== pageNum || v.truncated === true) ||
          (!page.length && count !== 0) || page.length > 100 || seen.size + page.length > count) return blocked('资产分页不完整或总数变化')
      total = count
      for (const row of page) {
        const assetId = id(row?.assetId ?? row?.id)
        if (!assetId || !validIp(row.ip) || seen.has(assetId)) return blocked('资产列表身份信息缺失或重复')
        seen.add(assetId)
        if (row.ip !== ip) continue
        if (match) return blocked('同一 IP 对应多个资产')
        match = { assetId, row }
      }
      if (seen.size === total) return match ?? blocked('未查到目标 IP 对应的资产')
    }
  }
  function byIp(ip: string) {
    signal.throwIfAborted()
    if (!lists.has(ip)) lists.set(ip, search(ip))
    return lists.get(ip)!
  }
  return { byId, byIp }
}

function conflicted(row: any) {
  const info = row.addressIdentity
  // ownershipVerified 关乎终端归属，留给原身份核实；这里仅检查台账中的地址矛盾。
  if (info != null && (typeof info !== 'object' || Array.isArray(info) ||
      info.state != null && info.state !== 'CONSISTENT' || info.declaredIp != null && info.declaredIp !== row.ip ||
      info.ledgerPrimaryIps != null && (!Array.isArray(info.ledgerPrimaryIps) || info.ledgerPrimaryIps.some((ip: unknown) => ip !== row.ip)))) return true
  return row.ipConflict === true || (row.wazuhIpConflicts != null && !Array.isArray(row.wazuhIpConflicts)) ||
    (row.ips != null && !Array.isArray(row.ips)) || ledger(row).ipConflict === true
}

async function resolveTarget(target: any, event: any, lookup: ReturnType<typeof assets>, signal: AbortSignal): Promise<Target> {
  const ip = target.ip
  if (ip != null && !validIp(ip)) return blocked('目标 IP 无效')
  const eventId = event && ip && ip === event.targetIp ? id(event.affectedAssetId) : null
  const requestedId = event ? target.asset_id : target.assetId
  let assetId = id(requestedId)
  if (requestedId != null && !assetId) return blocked('目标资产编号无效')
  if (assetId && eventId && assetId !== eventId) return blocked('同一 IP 的建议与事件资产编号冲突')
  assetId ??= eventId
  let listed
  try {
    if (!assetId) {
      if (!ip) return blocked(event ? '缺少受管主机目标' : '缺少执行设备的资产编号和 IP')
      const match = await lookup.byIp(ip)
      if (match.status === 'blocked') return match
      assetId = match.assetId
      listed = match.row
    }
    if (!assetId) return blocked('目标资产编号无效')
    const row = await lookup.byId(assetId)
    if (id(row?.assetId) !== assetId || !validIp(row.ip) || ip != null && row.ip !== ip) return blocked('资产详情与目标编号或 IP 不一致')
    if (conflicted(row) || listed && conflicted(listed)) return blocked('目标资产存在 IP 冲突')
    const source = row.source
    if (!text(source) || source.trim() !== source) return blocked('资产详情来源缺失或格式无效')
    if (listed?.source != null && listed.source !== source) return blocked('资产列表与详情来源冲突')
    if (!event) {
      if (target.deviceId != null && target.deviceId !== target.value) return blocked('执行设备编号冲突')
      return { status: 'resolved', assetId, ip: row.ip, source, deviceId: target.value }
    }
    return { status: 'resolved', assetId, ip: row.ip, source, ...(event.affectedAssetId == null && { ledger: ledger(row) }) }
  } catch (error) {
    return blocked(`资产${assetId ? '详情' : '列表'}查询失败（${failure(error, signal)}）`)
  }
}

async function targetSources(result: any, actions: any[], lookup: ReturnType<typeof assets>, signal: AbortSignal) {
  const advice = result.recommended_actions
  const hostTargets: (Target | null)[] = Array(advice.length).fill(null)
  const deviceTargets: (Target | null)[] = Array(actions.length).fill(null)
  const size = advice.length + actions.length
  let index = 0
  async function next() {
    while (index < size) {
      signal.throwIfAborted()
      const i = index++
      if (i < advice.length) {
        const { target } = advice[i]
        if (!target || typeof target !== 'object' || Array.isArray(target) || !target.ip && !target.asset_id) {
          if (!readOnly.test(advice[i].action)) hostTargets[i] = blocked('原建议没有可核实的目标 IP 或资产编号')
        } else if (needsHost(advice[i], result, actions)) hostTargets[i] = await resolveTarget(target, result, lookup, signal)
      } else {
        const j = i - advice.length
        const device = executionDevice(actions[j], advice)
        if (device) deviceTargets[j] = await resolveTarget(device, null, lookup, signal)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, size) }, next))
  return { hostTargets, deviceTargets }
}

// 仅按绑定键取证，不判断同机；不以两侧字段相符作为返回证据的前提。
async function identities(actions: any[], assetId: number | null, call: Call, signal: AbortSignal, lookup: ReturnType<typeof assets>) {
  const keys = new Map<string, { deviceId: string; agentId: string; sourceAssetId: number | null }>()
  for (const a of actions) {
    const binding = boundHost(a)
    if (!binding) continue
    const { deviceId, agentId, device } = binding
    const sourceAssetId = id(device.assetId)
    keys.set(JSON.stringify([deviceId, agentId, sourceAssetId]), { deviceId, agentId, sourceAssetId })
  }
  if (!keys.size) return []
  async function read(fetch: () => Promise<any>, project: (row: any) => any) {
    signal.throwIfAborted()
    try {
      const row = await fetch()
      if (!row || typeof row !== 'object' || Array.isArray(row) || !Object.keys(row).length) return null
      return project(row)
    } catch (error) { failure(error, signal); return null }
  }
  const terminals = [...keys.values()]
  const [record, links] = await Promise.all([
    assetId ? read(() => lookup.byId(assetId), ledger) : null,
    Promise.all(terminals.map(({ sourceAssetId, agentId }) => sourceAssetId ?
      read(() => call('master', 'get_soc_asset_source_identities_resolve', { sourceAssetId, externalId: agentId }, false)
        .then(reply => 'data' in reply ? reply.data : reply), link) : null)),
  ])
  signal.throwIfAborted()
  return terminals.map((t, i) => ({ ...t, ledger: record, link: links[i] }))
}

export function create(soc: Soc) {
  return {
    responseMode: 'complete' as const,
    inputSchema: { type: 'object', required: ['incidentId'], additionalProperties: false, properties: {
      incidentId: { type: 'string', pattern: '^INC-[0-9]{8}-[0-9]{6}$' },
      expectedJudgementId: { type: 'string', minLength: 1 }, expectedEvidenceVersion: { type: 'integer', minimum: 0 },
    } },
    connections: (config: any) => Object.values<string>(config.connections),
    prepare: (input: Input, config: any) => prepare(soc, input, config),
    components: {
      async incident(input: Input, config: any, ctx: any) {
        const { incidentId, expectedJudgementId, expectedEvidenceVersion } = input
        try {
          const row = data(await readOnceMore(ctx.signal, () => api(soc, config, ctx)('correlate', 'get_correlate_incident_by_incident_id', { incidentId })))
          const { latestJudgementId: judgementId, judgeEvidenceVersion: evidenceVersion, judgeStatus } = row
          if (row.incidentId !== incidentId || row.merged || row.mergedIntoIncidentId || row.canonicalIncidentId && row.canonicalIncidentId !== incidentId ||
              expectedJudgementId !== undefined && judgementId !== expectedJudgementId || expectedEvidenceVersion !== undefined && evidenceVersion !== expectedEvidenceVersion) {
            return stop(incidentId, 'mismatch', '事件、研判编号或证据版本已变化')
          }
          if (judgeStatus === 'IN_PROGRESS') return stop(incidentId, 'running', '研判进行中')
          if (judgeStatus === 'FAILED') return stop(incidentId, 'failed', '研判失败')
          if (judgeStatus === 'STALE') return stop(incidentId, 'stale', '研判依据已过期')
          if ([null, 'PENDING'].includes(judgeStatus) && !judgementId && !row.judgeTime && !row.judgeLeaseUntil &&
              !row.judgeSummary && !row.judgeVerdict && row.judgeBasedEvidenceVersion == null) return { incidentId }
          if (judgeStatus !== 'DONE' || !text(judgementId)) return stop(incidentId, 'unavailable', '未取得可核实的研判状态')
          if (!Number.isSafeInteger(evidenceVersion) || evidenceVersion < 0 || evidenceVersion !== row.judgeBasedEvidenceVersion) {
            return stop(incidentId, 'stale', '证据版本缺失或已变化')
          }
          return { incidentId, judgementId, evidenceVersion, judgeVerdict: row.judgeVerdict, judgeValidationStatus: row.judgeValidationStatus,
            affectedAssetId: row.affectedAssetId, sourceIp: row.sourceIp, targetIp: row.targetIp }
        } catch (e) { return stop(incidentId, 'unavailable', `事件详情读取失败（${detail(e, ctx.signal)}）`) }
      },
      async judgement(row: any, config: any, ctx: any) {
        if (row.state) return row
        const { incidentId } = row
        try {
          const records = rows(await readOnceMore(ctx.signal, () => api(soc, config, ctx)('correlate', 'get_correlate_incident_judgements', { incidentId })))
          return basis(row, records)
        } catch (e) { return stop(incidentId, 'unavailable', `正式研判记录读取或解析失败（${detail(e, ctx.signal)}）`) }
      },
      async recommend(result: any, config: any, ctx: any) {
        if (result.state !== 'ready') return result
        const call = api(soc, config, ctx)
        let actions: any[], status = 'success'
        const gaps = [...result.gaps]
        try {
          actions = rows(await readOnceMore(ctx.signal, () => call('response', 'get_resp_actions_recommend', { incidentId: result.incidentId })))
          if (actions.some(a => !text(a?.actionKey) || !text(a.executable))) throw Error('推荐数据不完整')
        } catch (e) {
          gaps.push(`SOC 推荐读取失败（${detail(e, ctx.signal)}），保留原建议，能力待核实`)
          status = 'unavailable'
          actions = []
        }
        ctx.signal.throwIfAborted()
        const lookup = assets(call, ctx.signal)
        const [terminalIdentities, targets] = await Promise.all([
          identities(actions, id(result.affectedAssetId), call, ctx.signal, lookup),
          targetSources(result, actions, lookup, ctx.signal),
        ])
        ctx.signal.throwIfAborted()
        return { ...result, capabilities: { status, actions }, gaps, terminalIdentities, ...targets }
      },
    },
  }
}
