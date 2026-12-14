import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { diagnosticProposalService } from '../../../extensions/security-operations/src/diagnostic-proposal-service.ts'

const { callLfxDiagnosticProposal } = await import(pathToFileURL(join(process.env.HARNESS_PROGRAM_ROOT, 'packages/host/hep-mcp/src/lfx-diagnostic-proposal.ts')))
const operation = 'get_soc_asset_port_evidence'
const args = { ip: '192.0.2.2', port: 80, protocol: 'tcp' }
const config = { workflow: 'troubleshooting-business-access', connections: { master: 'mock-master' } }
const rules = { portEvidence: { alias: 'master', operation } }
const choices = [{ check: 'portEvidence', connection: 'mock-master', operation, args }]

function fixture(propose) {
  let calls = 0
  const context = { signal: AbortSignal.timeout(1000), shared: { connection_fingerprints: { 'mock-master': 'fixed' } }, call: fn => fn() }
  const services = Object.assign(() => assert.fail('提议不得执行 MCP 操作'), { fingerprint: () => 'fixed',
    describe: async (connection, name) => ({ readonly: true, inputSchema: { type: 'object' }, operation: name, connection, fingerprint: 'fixed' }),
    validateSchema: (_schema, value) => value.port === 80,
    propose: async (...parameters) => { calls++; return propose(...parameters) },
  })
  return { context, services, calls: () => calls }
}

function choose(fixture, selected = choices, time = 200, declaration = rules) {
  return callLfxDiagnosticProposal(config, fixture.context, fixture.services, declaration,
    { choices: selected, facts: [], candidates: [], timeout_ms: time })
}

test('冻结目录外、未绑定来源或模型换参均被拦住，只回传候选和依据', async () => {
  const f = fixture(async () => ({ proposal: { check: 'portEvidence', args, reason: '区分监听缺口' } }))
  await assert.rejects(choose(f, [{ ...choices[0], check: 'outside' }]), /未登记/)
  await assert.rejects(choose(f, [{ ...choices[0], connection: 'other-source' }]), /冻结来源/)
  assert.equal(f.calls(), 0)
  assert.deepEqual(await choose(f), { check: 'portEvidence', reason: '区分监听缺口' })
  const changed = fixture(async () => ({ proposal: { check: 'portEvidence', args: { ...args, ip: '192.0.2.3' }, reason: '换对象' } }))
  await assert.rejects(choose(changed), /未匹配冻结候选/)
})

test('未经 Schema 证明的 GET 参数不提交模型，正常模型服务消费流式结果', async () => {
  const f = fixture(async () => assert.fail('未核对参数不调用模型'))
  assert.equal((await choose(f, [{ ...choices[0], args: { ...args, port: 81 } }])).check, null)
  assert.equal(f.calls(), 0)
  const prompt = '从固定样例选下一步。'
  const infer = diagnosticProposalService({ async prepareCall() { return { config: {}, async *stream(request) {
    assert.equal(request.system, prompt)
    yield { type: 'text-delta', text: '{"check":null,"reason":"无能力"}' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  } } } }, () => ({ provider: 'fixture', model: 'fixture' }), prompt)
  assert.equal((await infer({ choices: [] }, f.context.signal)).proposal.check, null)
})

test('默认未启用提议，已启用模型超预算后不等待忽略取消的模型', async () => {
  const f = fixture(async () => delay(100, { proposal: { check: null, reason: '过期结果' } }))
  await assert.rejects(choose(f, choices, 200, null), /未启用/)
  assert.equal(f.calls(), 0)
  await assert.rejects(choose(f, choices, 25), { name: 'TimeoutError' })
  assert.equal(f.calls(), 1)
})
