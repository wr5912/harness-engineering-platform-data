import assert from 'node:assert/strict'

export const incidentId = 'INC-20261015-000021'
export const lockedId = 'INC-20261015-000020'
export const untouchedId = 'INC-20261015-000022'
export const judgementId = 'inventory-judgement-21'
export const claim = 'create_incident_judgement_claim'
export const result = 'update_incident_judgement_result'
export const fail = 'create_correlate_incident_judgement_fail'
export const pending = 'get_correlate_incident_judge_pending'
export const modelRoute = { provider: 'inventory-fixture', model: 'inventory-fixture-model', reasoningEffort: 'low' }
const alertId = 'inventory-alert-21'
const inventory = '例行资产盘点'
const observedAt = '2026-10-15T00:00:00Z'
const asset = { assetId: 9106, ip: '192.0.2.10', hostname: 'inventory.example.test' }

// 单独声明夹具的调度操作，不从候选的操作白名单反向生成。
const contract = {
  correlate: [
    [claim, 'POST', '/correlate/incident/{incidentId}/judgement/claim', 'tool', { incidentId: 'string' }],
    [result, 'PUT', '/correlate/incident/judgement/{judgementId}/result', 'tool', { judgementId: 'string', body: 'object' }],
    [fail, 'POST', '/correlate/incident/judgement/{judgementId}/fail', 'tool', { judgementId: 'string', body: 'object' }],
    ['get_correlate_incident_by_incident_id', 'GET', '/correlate/incident/{incidentId}', 'template', { incidentId: 'string' }],
    ['get_correlate_reasoning_rules_by_rule_id', 'GET', '/correlate/reasoning/rules/{ruleId}', 'template', { ruleId: 'integer' }],
    ['get_correlate_threat_intel', 'GET', '/correlate/threat-intel'],
    ['get_correlate_intel_check', 'GET', '/correlate/intel/check'],
    [pending, 'GET', '/correlate/incident/judge/pending', 'tool', { pageNum: 'integer', pageSize: 'integer', previewPriority: 'boolean' }],
  ],
  detect: [
    ['get_detect_alert_by_alert_id', 'GET', '/detect/alert/{alertId}', 'template', { alertId: 'string' }],
    ['list_detect_whitelist', 'GET', '/detect/whitelist/list', 'resource'],
  ],
  event: [['search_event', 'POST', '/event/search', 'tool', { body: 'object' }]],
  master: [
    ['get_soc_asset_by_asset_id', 'GET', '/soc/asset/{assetId}', 'template', { assetId: 'integer' }],
    ['get_soc_asset_importance', 'GET', '/soc/asset/{assetId}/importance', 'template', { assetId: 'integer' }],
    ['get_soc_asset_biz_systems', 'GET', '/soc/asset/{assetId}/biz-systems', 'template', { assetId: 'integer' }],
  ],
  ingest: [['get_ingest_devices_by_asset_by_asset_id', 'GET', '/admin/ingest/devices/by-asset/{assetId}', 'template', { assetId: 'integer' }]],
  graph: [
    ['get_graph_enrich_topology_by_asset_id', 'GET', '/graph/enrich/topology/{assetId}', 'template', { assetId: 'integer' }],
    ['get_graph_identity_asset_accounts', 'GET', '/graph/identity/asset/{assetId}/accounts', 'template', { assetId: 'integer' }],
    ['get_graph_lm_login_sequence', 'GET', '/graph/lm/login/sequence'],
    ['get_graph_flow_host_pair_ports', 'GET', '/graph/flow/host/pair/ports'],
  ],
}
const origin = alias => `https://${alias}.offline.invalid`
const connection = alias => `ai-soc-${alias}`

export function inventoryWriteSpec() {
  const paths = Object.fromEntries(contract.correlate.filter(([name]) => [claim, result, fail].includes(name))
    .map(([operationId, method, path, _kind, fields]) => [path, { [method.toLowerCase()]: {
      operationId, responses: { 200: { description: '盘点回执' } },
      parameters: Object.entries(fields).filter(([name]) => name !== 'body')
        .map(([name, type]) => ({ name, in: 'path', required: true, schema: { type } })),
      ...(fields.body === 'object' ? { requestBody: { required: true, content: { 'application/json': { schema: { type: 'object' } } } } } : {}),
    } }]))
  return { openapi: '3.0.3', info: { title: '离线盘点接口', version: '1' }, servers: [{ url: origin('correlate') }], paths }
}

const entries = Object.entries(contract).flatMap(([alias, rows]) => rows.map(([name, method, path, kind = 'tool', fields = {}]) => ({
  kind, serverId: connection(alias), name, httpOperation: { method, path },
  inputSchema: { type: 'object', properties: Object.fromEntries(Object.entries(fields).map(([key, type]) => [key, { type }])),
    ...(method !== 'GET' ? { required: Object.keys(fields) } : {}) },
  ...(kind === 'template' ? { uriTemplate: origin(alias) + path } : kind === 'resource' ? { uri: origin(alias) + path } : {}),
})))
const success = data => ({ code: 200, data })
const nativeTool = (body, status) => ({ isError: status >= 400, content: [{ type: 'text', text: JSON.stringify(body) }],
  _meta: { 'io.deepseek.dsh/openapi-response': { status } } })

export function inventoryFixture({ fast = false, missingAlerts = false, invalidModel = false, lostWrite = false, captureEvidence } = {}) {
  const calls = [], discoveries = [], preparations = [], messages = [], unexpected = []
  const servers = Object.keys(contract).map(alias => ({ id: connection(alias), specUrl: `${origin(alias)}/openapi.json` }))
  function body(operation, args = {}) {
    switch (operation) {
      case pending: return success({ rows: [lockedId, lockedId, incidentId, untouchedId].map(id => ({ incidentId: id })), total: 4 })
      case claim:
        assert.deepEqual(Object.keys(args), ['incidentId'])
        return args.incidentId === lockedId ? { code: 409, msg: '不可领取' }
          : success({ incidentId: args.incidentId, judgementId })
      case 'get_correlate_incident_by_incident_id': return success({ incidentId: args.incidentId, incidentType: inventory,
        affectedAssetId: asset.assetId, contributingAlertsJson: missingAlerts ? [] : [alertId], firstSeenTime: observedAt, lastSeenTime: observedAt })
      case 'get_detect_alert_by_alert_id': return success({ alert_id: args.alertId, alert_type: '资产盘点记录', source: 'EDR',
        affected_asset_id: asset.assetId, created_at: observedAt, ocsf: { device: { asset: { uid: String(asset.assetId) }, ip: asset.ip, hostname: asset.hostname } } })
      case 'list_detect_whitelist': return success(fast ? [{ whitelistId: 'inventory-list-21', enabled: true, type: 'ASSET_ID', value: String(asset.assetId) }] : [])
      case 'get_correlate_threat_intel': return success({ rows: [], total: 0 })
      case 'get_correlate_intel_check': return success({ hit: false, matches: [] })
      case 'get_soc_asset_by_asset_id': return success(asset)
      case 'get_soc_asset_importance': return success({ importance: 'low' })
      case 'get_graph_enrich_topology_by_asset_id': return success({ neighbors: [] })
      case 'search_event': return success({ items: [], total: 0 })
      case 'get_correlate_reasoning_rules_by_rule_id':
      case 'get_soc_asset_biz_systems':
      case 'get_ingest_devices_by_asset_by_asset_id':
      case 'get_graph_identity_asset_accounts':
      case 'get_graph_lm_login_sequence':
      case 'get_graph_flow_host_pair_ports': return success([])
      case result:
        if (lostWrite) throw new Error('模拟保存回执中断')
        return success({ replayed: false })
      case fail: return success({ replayed: false })
      default: throw new Error(`测试夹具未登记业务操作：${operation}`)
    }
  }
  async function dispatch(request, signal) {
    signal.throwIfAborted()
    assert.ok(servers.some(server => server.id === request.serverId))
    const catalog = entries.filter(entry => entry.serverId === request.serverId)
    if (request.action === 'test') {
      discoveries.push(request.serverId)
      return { status: 200, value: {
        tools: catalog.filter(entry => entry.kind === 'tool'),
        resources: { resources: catalog.filter(entry => entry.kind === 'resource') },
        resourceTemplates: { resourceTemplates: catalog.filter(entry => entry.kind === 'template') },
      } }
    }
    const entry = catalog.find(item => request.action === 'callTool' && item.kind === 'tool' && item.name === request.toolName
      || request.action === 'readResource' && (item.kind === 'template' && item.uriTemplate === request.uriTemplate || item.kind === 'resource' && item.uri === request.uri))
    if (!entry) {
      unexpected.push(request)
      throw new Error('隔离测试拒绝未登记调度')
    }
    calls.push({ name: entry.name, ...structuredClone(request) })
    const data = body(entry.name, request.arguments)
    const value = entry.kind === 'tool' ? nativeTool(data, data.code)
      : { contents: [{ uri: entry.uri ?? entry.uriTemplate, mimeType: 'application/json', text: JSON.stringify(data) }] }
    return { status: 200, value }
  }
  const llm = { async prepareCall(config, signal) {
    signal.throwIfAborted()
    preparations.push(structuredClone(config))
    return { config, async *stream(request) {
      const { signal, ...prepared } = request
      signal.throwIfAborted()
      const observation = { request: structuredClone(prepared) }
      messages.push(observation)
      observation.evidence = await captureEvidence?.()
      // 规则门槛边界取 0.75；多出的普通字段用于确认原业务校验确实执行。
      const text = JSON.stringify({ unified_event_id: incidentId, verdict: '误报',
        primary_claim: { type: inventory, result: '证据不足' }, secondary_findings: null, confidence_score: 0.75,
        attack_stage: null, technique: null, technique_name: null, verified_facts: [], key_claims: [], counter_evidence: [],
        uncertainty_notes: '部分盘点资料未提供。', attack_chain_speculation: { current_stage: null, observed_path: [], possible_next_steps: [], supporting_evidence: [] },
        rule_optimization_suggestions: [], recommended_actions: [], reasoning_summary: '仅观察到例行盘点记录；尚无其他事实供核对。',
        ...(invalidModel ? { inventory_fixture_extra: '多余的普通字段' } : {}),
      })
      yield { type: 'text-delta', text: text.slice(0, 97) }
      yield { type: 'text-delta', text: text.slice(97) }
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }
  } }
  return { calls, discoveries, preparations, messages, unexpected, servers, dispatch, llm }
}
