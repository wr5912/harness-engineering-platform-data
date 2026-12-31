import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { pythonFixture } from './python-fixture.mjs'

const sample = JSON.parse(`{
  "analyzedAt": "2026-10-10T04:03:02.000Z",
  "full": {
    "incident_id": "INC-20261010-000001",
    "run_id": "run-12345678-1234-4234-8234-123456789abc",
    "route": "five_source",
    "status": "completed",
    "llm_invoked": true,
    "mcp_calls": 12,
    "mcp_failures": 1,
    "validation": { "status": "passed" },
    "result": {
      "verdict": "真实告警",
      "primary_claim": { "type": "异常访问", "result": "支持" },
      "findings": [{ "type": "后续活动", "nature": "可疑异常", "description": "连接仍需核验。",
        "evidence": [{ "source": "graph", "field": "firewall_sessions[0].pass_count", "value": 1 }] }],
      "confidence_score": 0.92,
      "attack_stage": "凭据访问",
      "technique": "T1078",
      "technique_name": "有效账户",
      "verified_facts": [{ "id": "F01", "fact": "主机与服务建立连接。", "source": "graph" }],
      "key_claims": [{
        "claim": "观察到连接行为",
        "result": "支持",
        "weight": 0.8,
        "evidence": [{ "source": "graph", "field": "related_hosts[0].name", "value": "<edge & gateway>" }]
      }],
      "counter_evidence": [{
        "claim": "服务已阻断",
        "fact": "仍发生过连接。",
        "source": "graph",
        "field": "firewall_sessions[0].pass_count",
        "value": 1
      }],
      "uncertainty_notes": "未确认服务端处置结果。",
      "attack_chain_speculation": {
        "current_stage": "凭据访问",
        "observed_path": [{ "description": "建立连接", "fact_refs": ["F01"] }],
        "possible_next_steps": [{ "technique": "T1078", "technique_name": "有效账户", "description": "可能继续尝试登录。" }],
        "supporting_evidence": ["F01"]
      },
      "rule_optimization_suggestions": [{ "rule_level": "检测规则", "suggestion": "加入连接结果条件。", "impact_scope": "同类告警" }],
      "recommended_actions": [{
        "priority": "P2",
        "action": "核查连接",
        "reason": "存在已观察到的连接。",
        "target": { "host_name": "edge", "ip": "192.0.2.1", "port": 443, "asset_id": "1" }
      }],
      "reasoning_summary": "已观察到连接。"
    }
  },
  "fast": {
    "incident_id": "INC-20261010-000002",
    "run_id": "run-12345678-1234-4234-8234-123456789abc",
    "route": "fast_classification",
    "status": "completed",
    "llm_invoked": false,
    "validation": { "status": "not_applicable_fast_classification" },
    "result": {
      "verdict": "误报",
      "matches": [{
        "source": "alert_whitelist",
        "entity_value": "edge",
        "entry_id": "list-entry-1",
        "list_version": "1",
        "queried_at": "2026-10-10T04:00:00.000Z",
        "evidence_refs": ["alert-1", "alert-2"]
      }]
    }
  }
}`)

const { analyzedAt, full, fast } = sample
const lead = '事件 INC-20261010-000001，完整研判结论：真实告警。'
const maxSummary = 500 - [...lead].length
const missing = { ...full.result, attack_stage: null, technique: undefined, technique_name: '  ' }
const mixed = { ...full.result, technique: null, technique_name: '含 < 和 & 的名称' }
const submissions = [
  { mode: 'full', analyzedAt, run: full },
  { mode: 'fast', analyzedAt, run: fast },
  { mode: 'full', analyzedAt, run: { ...full, result: missing } },
  { mode: 'full', analyzedAt, run: { ...full, result: mixed } },
  ...[maxSummary, maxSummary + 1].map(count => ({ mode: 'full', analyzedAt, run: { ...full, model: 'model-native',
    result: { ...full.result, reasoning_summary: '🧪'.repeat(count) } } })),
]
const [fullReport, fastReport, missingReport, mixedReport, boundedReport, longReport] = pythonFixture('reports', submissions)

for (const [route, terminal] of [
  ['full', fullReport], ['fast', fastReport],
]) {
  test(`${route} 研判 HTML 核对冻结格式与安全交付字段`, () => {
    const run = sample[route]
    const { reportHtml: html, ...body } = terminal.body
    if (route === 'full') {
      assert.match(html, /攻击与异常行为发现[\s\S]*后续活动[\s\S]*可疑异常[\s\S]*连接仍需核验。[\s\S]*firewall_sessions\[0\]\.pass_count/u)
      assert.match(terminal.saved.result.delivery.markdown, /连接仍需核验/u)
      assert.deepEqual(terminal.saved.result.delivery.summary.findings, [{ type: '后续活动', nature: '可疑异常', description: '连接仍需核验。' }])
    } else {
      assert.equal(createHash('sha256').update(html).digest('hex'), 'd06154faa403ef56d4a82406e4352b9f86622a23cb78681e1c8f9ec472e0d5a3')
    }
    assert.equal(terminal.saved.report_html, html)
    assert.deepEqual(body, {
      runId: run.run_id, route: run.route, llmInvoked: run.llm_invoked, verdict: run.result.verdict,
      validationStatus: run.validation.status, schemaVersion: '1.0', agentName: 'threat-analysis',
      summary: route === 'full' ? '事件 INC-20261010-000001，完整研判结论：真实告警。已观察到连接。'
        : '事件 INC-20261010-000002，快速研判结论：误报。命中 1 条名单记录；依据名单规则生成，未进行完整行为研判。',
      resultJson: { ...run, schema_version: '1.0' }, ...(route === 'full' ? { confidence: 0.92 } : {}),
    })
  })
}

test('完整报告三栏保留已有字段，缺值显示无且不改变研判数据', () => {
  const core = missingReport.body.reportHtml.split('<h2>核心判断</h2>')[1].split('<h2>攻击链分析</h2>')[0]
  assert.match(core, /<strong>攻击阶段：<\/strong> 无<\/p><p><strong>攻击技术：<\/strong> 无<\/p><p><strong>技术名称：<\/strong> 无<\/p>/u)
  assert.match(missingReport.body.reportHtml, /<strong>当前阶段：<\/strong> 凭据访问/u)
  assert.deepEqual(missingReport.body.resultJson.result, JSON.parse(JSON.stringify(missing)))
  assert.match(mixedReport.body.reportHtml, /<strong>攻击阶段：<\/strong> 凭据访问<\/p><p><strong>攻击技术：<\/strong> 无<\/p><p><strong>技术名称：<\/strong> 含 &lt; 和 &amp; 的名称<\/p>/u)
  assert.doesNotMatch(fastReport.body.reportHtml, /<strong>(?:攻击阶段|攻击技术|技术名称)：<\/strong>/u)
})

test('完整研判按 Unicode 码点计算 SOC 摘要上限，并保留实际模型', () => {
  assert.equal(boundedReport.body.summary, lead + '🧪'.repeat(maxSummary))
  assert.equal(longReport.body.summary, lead + '完整研判依据与建议见报告。')
  assert.equal(boundedReport.body.model, 'model-native')
  assert.equal(boundedReport.body.resultJson.model, 'model-native')
})
