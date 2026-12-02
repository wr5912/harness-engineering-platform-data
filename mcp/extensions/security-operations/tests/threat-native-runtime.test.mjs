import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { claim, fail, incidentId, inventoryFixture, inventoryWriteSpec, judgementId, lockedId, modelRoute, pending, result } from './threat-native-runtime-fixtures/inventory.mjs'

// 可通过安全运营扩展现有的 tests/*.test.mjs 入口运行，也可以单独 node --test 本文件。
const assetRoot = fileURLToPath(new URL('../../../../', import.meta.url))
const program = process.env.HARNESS_PROGRAM_ROOT
const python = process.env.HEP_LFX_PYTHON
const main = 'threat-analysis', batch = 'threat-analysis-pending'
const hash = bytes => createHash('sha256').update(bytes).digest('hex')
const terminalStates = ['completed', 'failed', 'interrupted']
const errorText = value => value?.message ?? JSON.stringify(value)

async function isolatedPlatform(t, migrated = false) {
  assert.ok(program && python, '请先加载已锁定的平台工具环境，不在测试里安装依赖')
  const requirements = await readFile(join(program, 'platform/mcp/lfx/requirements.txt'), 'utf8')
  assert.match(requirements, /^lfx==1\.13\.1$/m)
  const version = execFileSync(python, ['-I', '-B', '-c', 'from importlib.metadata import version; print(version("lfx"))'], { encoding: 'utf8' }).trim()
  assert.equal(version, '1.13.1')
  t.diagnostic(`锁定执行器版本：${version}`)

  const root = await realpath(await mkdtemp(join(tmpdir(), 'secops-native-runtime-test-')))
  // 文件、Python 算法工作区和第三方缓存均位于本次测试目录；不修改真实工作区或程序树。
  const keys = ['HOME', 'XDG_CACHE_HOME', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'TMPDIR', 'PYTHONDONTWRITEBYTECODE']
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value
    }
    // root 是本次 mkdtemp 的绝对返回值，不来自业务输入。
    await rm(root, { recursive: true, force: true })
  })
  const scratch = join(root, 'tmp')
  for (const key of keys) {
    const value = key === 'PYTHONDONTWRITEBYTECODE' ? '1' : key === 'TMPDIR' ? scratch : join(root, key.toLowerCase())
    if (key !== 'PYTHONDONTWRITEBYTECODE') await mkdir(value, { mode: 0o700 })
    process.env[key] = value
  }
  const plugin = join(program, 'platform/plugin'), sources = join(plugin, 'src/mcp')
  const require = createRequire(join(plugin, 'package.json'))
  await symlink(join(plugin, 'node_modules'), join(root, 'node_modules'), 'dir')
  const { businessModule } = await import(pathToFileURL(join(program, 'platform/extensions/business-module.mts')).href)
  const bindings = ['@hep-extension/report-document', '@hep-extension/threat-frozen-inference']
  const adapter = fileURLToPath(new URL('../src/threat-composition-adapter.ts', import.meta.url))
  const modules = [
    ['createRegistry, executeComposition, dryRunComposition', join(sources, 'executor.ts')],
    ['resolveComposition, persistCompositionCandidate', join(sources, 'composition-version.ts')],
    ['readCompositions, publishCompositionVersion', join(sources, 'compositions.ts')],
    ['workflowRuns', join(sources, 'workflow-runs.ts')],
    ['readApiDescription, buildApiRequest', join(sources, 'openapi-client.ts')],
    ['createSoc', join(sources, 'soc.ts')], ['threatCompositionAdapter', adapter],
    ['createThreatExchange', fileURLToPath(new URL('../src/threat-exchange.ts', import.meta.url))],
  ]
  const outfile = join(root, 'runtime.mjs')
  // 只编译同一平台源码入口到隔离目录；不替换调度器、LFX HTTP、Run 或业务组件。
  await require('esbuild').build({ stdin: { contents: modules.map(([names, file]) => `export { ${names} } from ${JSON.stringify(file)}`).join('\n'), resolveDir: plugin },
    outfile, bundle: true, packages: 'external', platform: 'node', target: 'node24', format: 'esm', logLevel: 'silent',
    alias: Object.fromEntries(bindings.map(name => [name, businessModule(assetRoot, name).file])),
  })
  const api = await import(pathToFileURL(outfile).href)
  const writeSpec = await api.readApiDescription('https://correlate.offline.invalid/openapi.json', async url => {
    assert.equal(url, 'https://correlate.offline.invalid/openapi.json')
    return JSON.stringify(inventoryWriteSpec())
  })
  function writeRequest(call) {
    const { url, init } = api.buildApiRequest(writeSpec, writeSpec.operations.get(call.name), call.arguments)
    assert.equal(url.origin, 'https://correlate.offline.invalid')
    assert.equal(url.search, '')
    return { path: url.pathname, method: init.method, body: init.body }
  }
  const bundleRoot = join(root, 'asset-root')
  await mkdir(join(bundleRoot, 'mcp/compositions'), { recursive: true })
  for (const id of [main, batch]) {
    const source = join(assetRoot, 'mcp/compositions', id), target = join(bundleRoot, 'mcp/compositions', id)
    await mkdir(target)
    await cp(join(source, 'src'), join(target, 'src'), { recursive: true })
    await cp(join(source, 'flow.json'), join(target, 'flow.json'))
  }
  const catalogFile = join(bundleRoot, 'mcp/compositions.json')
  await cp(join(assetRoot, 'workspace.json'), join(bundleRoot, 'workspace.json'))
  async function definition(id) {
    const entry = JSON.parse(await readFile(join(assetRoot, 'mcp/compositions', id, 'composition.json'), 'utf8'))
    const { flowDigest: _previousFlow, implementation: _previousImplementation, publishedAt: _publishedAt, ...config } = entry.draft ?? entry.published
    const { reasoning: _businessAgent, fixedDependencies: _oldDependency, ...options } = config.options ?? {}
    return { ...config, options }
  }
  async function captureEvidence() {
    // 只读本测试临时目录中本次 Python 进程生成的证据；模型夹具不依据它改写回复。
    const dirs = (await readdir(scratch)).filter(name => name.startsWith('secops-judgement-'))
    assert.equal(dirs.length, 1)
    const workspace = join(scratch, dirs[0]); const cases = (await readdir(workspace)).filter(name => /^run-[a-f0-9-]{36}$/.test(name))
    assert.equal(cases.length, 1)
    return await readFile(join(workspace, cases[0], 'fusion/five-source-output.json'), 'utf8')
  }
  function registry(fixture, runRoot, exchange) {
    const native = api.createSoc(fixture.dispatch, () => fixture.servers)
    const lfxAdapter = Object.assign(native, api.threatCompositionAdapter(fixture.dispatch, native.fingerprint, fixture.llm), exchange)
    return { ...api.createRegistry(), runRoot, extension: { id: 'isolated-inventory-fixture', lfxAdapter },
      openapi: new Map(fixture.servers.map(server => [server.id, server])) }
  }
  const catalog = { schema_version: '1.0', compositions: [] }
  async function freeze(id, config) {
    const fixture = inventoryFixture(), selected = registry(fixture, root)
    const resolved = await api.resolveComposition(bundleRoot, config, catalog, selected.extension, { candidate: true })
    assert.equal(resolved.bundle.engine, 'lfx==1.13.1')
    assert.equal(resolved.bundle.schemaVersion, 2)
    assert.match(resolved.contractDigest, /^[a-f0-9]{64}$/)
    const input = id === main ? { incident_id: incidentId } : { batch_size: 1 }
    const dry = await api.dryRunComposition({ ...selected, extension: resolved.extension }, resolved.config, input, catalog)
    assert.equal(dry.upstreamRequests, 0)
    assert.deepEqual([...fixture.discoveries, ...fixture.calls, ...fixture.preparations], [])
    api.persistCompositionCandidate(bundleRoot, resolved, catalog)
    const entry = { id }
    api.publishCompositionVersion(entry, resolved.config)
    catalog.compositions.push(entry)
    await writeFile(catalogFile, JSON.stringify(catalog))
    return entry
  }
  const source = await definition(main)
  assert.equal(source.workflow, main)
  const reasoning = migrated ? { reasoning: 'business-agent' } : { analysisModel: modelRoute }
  const child = await freeze(main, { ...source, options: reasoning })
  const parentSource = await definition(batch)
  assert.equal(parentSource.workflow, batch)
  const parent = await freeze(batch, { ...parentSource, options: { ...parentSource.options, ...(migrated ? reasoning : {}),
    fixedDependencies: [{ compositionId: main, versionId: child.publishedVersionId }],
  } })
  // 隔离快照中的草稿已不可读；运行必须用官方解析器从真正冻结的版本装载。
  for (const id of [main, batch]) await writeFile(join(bundleRoot, 'mcp/compositions', id, 'flow.json'), 'not-a-draft-flow\n')
  const frozenCatalog = api.readCompositions(catalogFile).catalog

  async function invoke(options = {}, entry = child) {
    const fixture = inventoryFixture({ ...options, captureEvidence })
    const runRoot = join(root, `run-${randomUUID()}`)
    const fixed = frozenCatalog.compositions.find(item => item.id === entry.id)
    let boundRunId
    const input = entry === child ? { incident_id: incidentId } : { batch_size: 1 }
    const runs = api.workflowRuns(runRoot)
    const exchange = api.createThreatExchange()
    const start = (executionId = `inventory-${randomUUID()}`) => api.executeComposition(registry(fixture, runRoot, exchange),
      bundleRoot, fixed.published, input, AbortSignal.timeout(120_000), frozenCatalog, false,
      { execution_id: executionId, role: 'target', onRun: id => { boundRunId = id } })
    let response
    const reported = []
    if (migrated) {
      const agentId = 'security-operations-expert'
      const owner = { scope: { agentId, instanceId: 'fixture', runtimeGeneration: 'fixture', sessionId: 'fixture-session' },
        subject: { id: 'fixture-course' } }
      const { runBusinessJudgement } = await import(new URL('../../../../../business-agents/agents/security-operations-expert/dsh/managed/threat-analysis/business-judgement.mjs', import.meta.url))
      const agent = { session: { id: owner.scope.sessionId }, model: { current: () => modelRoute } }
      const llm = { ...fixture.llm }
      const ctx = { llm, mcpSessionManager: {
        groupUrl: () => 'https://platform.offline.invalid',
        groupFetch: () => async (_, init) => {
          const { id, params } = JSON.parse(init.body)
          const call = (payload, context = owner) => exchange.exchangeWorkflow(payload, context, init.signal, (selection, matches) => {
            assert.equal(selection.compositionId, entry.id)
            assert.ok(matches(fixed.published))
            return start(selection.execution.execution_id)
          }, runId => runs.inspect(runId, true))
          if (params.action === 'submit') {
            reported.push(params.output)
            await assert.rejects(call({ ...params, input_sha256: '0'.repeat(64) }), /证据快照/)
            await assert.rejects(call(params, { ...owner, scope: { ...owner.scope, sessionId: 'wrong-session' } }), /不属于/)
          }
          const value = await call(params)
          if (params.action === 'start') {
            response = value
            assert.equal((await call(params)).result.run_id, value.result.run_id)
          }
          if (params.action === 'submit') await assert.rejects(call(params), /证据快照/)
          return Response.json({ jsonrpc: '2.0', id, result: { ok: true, value } })
        },
      } }
      const occurrence = entry === parent ? `schedule-${hash('due-fixture')}` : undefined
      const terminal = await runBusinessJudgement(ctx, { agent, arguments: input }, occurrence, AbortSignal.timeout(120_000))
      assert.equal(terminal.ok, true)
    } else response = await start()
    assert.equal(response.ok, true, errorText(response.error))
    assert.equal(response.result.run_id, boundRunId)
    let run = runs.inspect(boundRunId, true)
    const signal = AbortSignal.timeout(120_000)
    while (run && !terminalStates.includes(run.status)) { await delay(50, undefined, { signal }); run = runs.inspect(boundRunId, true) }
    assert.equal(run?.status, 'completed', errorText(run?.error))
    assert.equal(run.composition_id, entry.id)
    assert.equal(run.version.versionId, entry.publishedVersionId)
    assert.equal(run.version.flowDigest, entry.published.flowDigest)
    assert.match(run.version.implementationDigest, /^[a-f0-9]{64}$/)
    assert.deepEqual(runs.active(), [])
    const files = await readdir(join(runRoot, 'mcp/.local/runs'))
    assert.deepEqual(files.filter(name => name.startsWith('run-')), [`${boundRunId}.json`])
    assert.deepEqual(fixture.unexpected, [])
    return { fixture, runs, run, reported }
  }
  return { invoke, child, parent, writeRequest }
}

function terminalCalls(fixture) {
  return fixture.calls.filter(row => [result, fail].includes(row.name))
}
function assertCaseTerminals(run, expected) {
  const nodes = Object.entries(run.nodes).filter(([id, node]) => /\/finish-[^/]+$/.test(id) && node.status === 'completed')
  assert.deepEqual(nodes.map(([id, node]) => [id.split('/').at(-1), node.result?.incident_id]).sort(), expected.toSorted())
}
function assertReport(t, run, runs, item, write) {
  const descriptor = item.report
  assert.equal(descriptor.id, `report-${item.run_id}`)
  assert.deepEqual(run.artifacts, [{ id: descriptor.id, filename: descriptor.filename, contentType: descriptor.contentType, bytes: descriptor.bytes }])
  const artifact = runs.artifact(run.run_id, descriptor.id)
  assert.equal(artifact.filename, `${item.incident_id}-${item.run_id}.html`)
  assert.equal(artifact.contentType, 'text/html; charset=utf-8')
  assert.ok(artifact.body.startsWith('<!doctype html>'))
  assert.match(artifact.body, /威胁事件研判报告/)
  assert.deepEqual(Buffer.from(artifact.body, 'utf8'), Buffer.from(write.arguments.body.reportHtml, 'utf8'))
  assert.equal(Buffer.byteLength(artifact.body, 'utf8'), descriptor.bytes)
  assert.equal(hash(artifact.body), descriptor.sha256)
  assert.equal(JSON.stringify(run.result).includes('<!doctype html>'), false)
  t.diagnostic(`原 HTML：${descriptor.bytes} bytes，SHA-256 ${descriptor.sha256}`)
}

function assertMessages(fixture, write) {
  assert.deepEqual(fixture.preparations, [{ ...modelRoute, temperature: 0.1 }, { ...modelRoute, temperature: 0.1 }])
  assert.equal(fixture.messages.length, 1, '置信度等于 0.75，只请求一次基础模型，不进入规则建议推理')
  const [{ request, evidence }] = fixture.messages
  assert.deepEqual(Object.keys(request).sort(), ['messages', 'model', 'provider', 'reasoningEffort', 'system', 'temperature'])
  assert.equal(hash(request.system), '1b8fdcb80ae58332392fdc4e1a0e6fdbab449f7eaff6290c44f08ab42abd10a1')
  const frozen = JSON.parse(evidence)
  assert.equal(frozen.unified_event_id, incidentId)
  assert.equal(frozen.event_snapshot.judgement_target.claim_type, '例行资产盘点')
  for (const domain of ['asset', 'edr_detail', 'graph', 'history', 'threat_intel']) assert.ok(Object.hasOwn(frozen.enriched_context, domain))
  assert.equal(write.arguments.body.resultJson.input_sha256, hash(evidence))
  const canonical = execFileSync(python, ['-I', '-B', '-c', 'import json,sys; sys.stdout.write(json.dumps(json.load(sys.stdin),ensure_ascii=False,sort_keys=True,separators=(",",":")))'],
    { input: evidence, encoding: 'utf8' })
  assert.deepEqual(request.messages, [{ role: 'user', content: [{ type: 'text', text:
    '请严格按照系统提示词研判以下安全事件。除该 JSON 外没有其他案例事实输入：\n\n' + canonical,
  }] }])
}

test('冻结威胁研判编排：真实执行器、组件、模型桥和原 HTML', { timeout: 300_000 }, async t => {
  const { invoke, child, parent, writeRequest } = await isolatedPlatform(t)
  await t.test('完整路径：固定两条消息不改写，原业务校验通过且只保存一次', async t => {
    const { fixture, runs, run } = await invoke()
    assert.equal(run.result.status, 'completed')
    const [item] = run.result.results
    assert.equal(item.incident_id, incidentId)
    assert.equal(item.status, 'completed')
    assert.equal(item.validation.status, 'passed')
    assert.equal(item.delivery.storage.summary.status, 'saved')
    const claims = fixture.calls.filter(row => row.name === claim)
    assert.deepEqual(claims.map(row => row.arguments), [{ incidentId }])
    assert.deepEqual(claims.map(writeRequest), [{ path: `/correlate/incident/${incidentId}/judgement/claim`, method: 'POST', body: undefined }])
    assert.deepEqual(terminalCalls(fixture).map(row => row.name), [result])
    const [write] = terminalCalls(fixture)
    const { body } = write.arguments
    assert.deepEqual(writeRequest(write), { path: `/correlate/incident/judgement/${judgementId}/result`, method: 'PUT', body: JSON.stringify(body) })
    assert.equal(write.arguments.judgementId, judgementId)
    assert.equal(body.runId, item.run_id)
    assert.equal(body.route, 'five_source')
    assert.equal(body.verdict, '误报')
    assert.equal(body.confidence, 0.75)
    assert.equal(body.validationStatus, 'passed')
    assert.ok(body.llmInvoked)
    assert.deepEqual(body.resultJson.result.rule_optimization_suggestions, [])
    assertMessages(fixture, write)
    assertCaseTerminals(run, [['finish-full', incidentId]])
    assertReport(t, run, runs, item, write)
  })
  await t.test('可解析但校验失败：不误报为通过，也不改走失败写入', async t => {
    const { fixture, runs, run } = await invoke({ invalidModel: true })
    const [item] = run.result.results
    assert.equal(item.status, 'completed')
    assert.equal(item.validation.status, 'failed')
    assert.match(item.validation.error, /unexpected fields.*inventory_fixture_extra/)
    assert.deepEqual(terminalCalls(fixture).map(row => row.name), [result])
    const [write] = terminalCalls(fixture)
    assert.equal(write.arguments.body.validationStatus, 'failed')
    assert.match(write.arguments.body.summary, /校验未通过/)
    assertMessages(fixture, write)
    assertCaseTerminals(run, [['finish-full', incidentId]])
    assertReport(t, run, runs, item, write)
  })
  await t.test('证据缺失：只保存失败终态，不生成报告或调用模型', async () => {
    const { fixture, run } = await invoke({ missingAlerts: true })
    const [item] = run.result.results
    assert.equal(run.result.status, 'failed')
    assert.equal(item.status, 'evidence_failed')
    assert.equal(item.delivery.storage.summary.status, 'saved')
    assert.equal(fixture.messages.length, 0)
    assert.deepEqual(terminalCalls(fixture).map(row => row.name), [fail])
    const [write] = terminalCalls(fixture)
    assert.deepEqual(writeRequest(write), { path: `/correlate/incident/judgement/${judgementId}/fail`, method: 'POST', body: JSON.stringify(write.arguments.body) })
    assert.equal(write.arguments.judgementId, judgementId)
    assert.equal(write.arguments.body.runId, item.run_id)
    assertCaseTerminals(run, [['finish-basic', incidentId]])
    assert.deepEqual(run.artifacts, [])
  })
  await t.test('快判写入回执丢失：保留已形成结论和未知保存状态，不重发或补偿', async t => {
    const { fixture, runs, run } = await invoke({ fast: true, lostWrite: true })
    const [item] = run.result.results
    assert.equal(run.result.complete, false)
    assert.deepEqual(run.result.counts, { total: 1, completed: 1, unknown: 1 })
    assert.equal(item.status, 'completed')
    assert.equal(item.validation.status, 'not_applicable_fast_classification')
    assert.equal(item.delivery.storage.summary.status, 'unknown')
    assert.equal(item.delivery.storage.summary.attempts, 1)
    assert.equal(fixture.messages.length, 0)
    assert.deepEqual(terminalCalls(fixture).map(row => row.name), [result])
    assertCaseTerminals(run, [['finish-basic', incidentId]])
    assertReport(t, run, runs, item, terminalCalls(fixture)[0])
  })
  await t.test('父批次真正使用固定子版本：拒领后继续一件，只在父 Run 归档同一原报告', async t => {
    const { fixture, runs, run } = await invoke({ fast: true }, parent)
    assert.deepEqual(run.version.definition.options.fixedDependencies, [{ compositionId: main, versionId: child.publishedVersionId }])
    assert.ok(Object.values(run.nodes).some(node => node.version_id === child.publishedVersionId))
    assert.equal(run.result.attempted, 1)
    assert.equal(run.result.completed, 1)
    assert.equal(run.result.skipped_claim_rejected, 1)
    assert.equal(run.result.stopped_reason, 'max_events')
    assert.deepEqual(run.result.results.map(item => [item.incident_id, item.status]), [[lockedId, 'skipped_claim_rejected'], [incidentId, 'completed']])
    assert.deepEqual(fixture.calls.filter(row => row.name === pending).map(row => row.arguments), [{ pageNum: 1, pageSize: 100, previewPriority: false }])
    assert.deepEqual(fixture.calls.filter(row => row.name === claim).map(row => row.arguments.incidentId), [lockedId, incidentId])
    assert.deepEqual(terminalCalls(fixture).map(row => row.name), [result])
    assert.equal(fixture.messages.length, 0)
    const item = run.result.results.at(-1)
    assert.notEqual(item.run_id, run.run_id)
    assert.equal(terminalCalls(fixture)[0].arguments.body.runId, item.run_id)
    assertCaseTerminals(run, [['finish-unclaimed', lockedId], ['finish-basic', incidentId]])
    assertReport(t, run, runs, item, terminalCalls(fixture)[0])
  })
})


test('迁移后的固定父子编排只通过业务模型形成结论并拒绝串案或重复结果', { timeout: 150_000 }, async t => {
  const { invoke, parent, child } = await isolatedPlatform(t, true)
  const { fixture, runs, run, reported } = await invoke({}, parent)
  const item = run.result.results.at(-1)
  assert.equal(item.status, 'completed')
  assert.equal(item.validation.status, 'passed')
  assert.equal(item.model_provider, modelRoute.provider)
  assert.equal(item.model, modelRoute.model)
  assert.equal(item.prompt_sha256, reported[0].prompt_sha256)
  assert.equal(reported.length, 1)
  assert.ok(Object.values(run.nodes).some(node => node.version_id === child.publishedVersionId))
  assert.equal(fixture.calls.filter(row => row.name === pending).length, 1)
  const writes = terminalCalls(fixture)
  assert.deepEqual(writes.map(row => row.name), [result])
  assertReport(t, run, runs, item, writes[0])
})

test('迁移后的模型回复不符合格式时仅写失败终态', { timeout: 150_000 }, async t => {
  const { invoke } = await isolatedPlatform(t, true)
  const { fixture, run, reported } = await invoke({ invalidModel: true })
  assert.equal(reported.length, 1)
  const [item] = run.result.results
  assert.equal(item.status, 'contract_failed')
  assert.equal(item.validation.status, 'failed')
  assert.deepEqual(terminalCalls(fixture).map(row => row.name), [fail])
  assert.deepEqual(run.artifacts, [])
})
