import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { create } from '../src/index.ts'

const program = process.env.HARNESS_PROGRAM_ROOT
const plugin = join(program, 'platform/plugin')
const packageRoot = fileURLToPath(new URL('../', import.meta.url))
const config = JSON.parse(await readFile(join(packageRoot, 'composition.json'), 'utf8'))
const input = { ranges: '192.0.2.0/30', excluded_ranges: '192.0.2.1' }
const scope = { includedRanges: input.ranges, excludedRanges: input.excluded_ranges, autoAdopt: false }
const previewId = '1234567890'.repeat(26), taskId = '1234567890'.repeat(25) + '1234567891'
const findingId = '9223372036854775803'
const testHash = 'private-fixture-hash'
const tool = { start: 'discover_assets', run: 'get_composition_run', artifact: 'get_composition_artifact', details: 'get_composition_details' }
const op = { plan: 'create_soc_discovery_tasks', scope: 'get_soc_discovery_tasks_scope', start: 'start_soc_discovery_tasks', task: 'get_soc_discovery_tasks_by_task_id' }
const envelope = value => JSON.parse(value.result.content[0].text)

async function waitUntil(action, accepts, limit = 30_000) {
  const until = Date.now() + limit
  while (Date.now() < until) {
    const value = await action()
    if (accepts(value)) return value
    await delay(40)
  }
  assert.fail('等待隔离回执超时')
}

// 原生 handler、Run 存储与官方 LFX；外部 SOC 在组合的 invoke 边界替换，不启动平台服务。
test('发现原生链：未启动、排队、首轮截止、重连、产物晚到和原 Run 只读回查', { timeout: 70_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'asset-discovery-native-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const { build } = await import(pathToFileURL(join(plugin, 'node_modules/esbuild/lib/main.js')))
  const compiled = join(root, 'platform.mjs')
  await symlink(join(plugin, 'node_modules'), join(root, 'node_modules'), 'dir')
  await build({ stdin: { contents: `export {createMcpHandler, createMcpGatewayFetchHandler} from './src/mcp/index.ts';
    export {lfxWorkflow} from './src/mcp/lfx-runtime.ts'; export {freezeLfxBundle} from './src/mcp/lfx-assets.ts';
    export {publishCompositionVersion} from './src/mcp/compositions.ts';
    export {getBusinessControl, withBusinessContext} from './src/business-control/core.ts'`,
    resolveDir: plugin, loader: 'ts' }, outfile: compiled, bundle: true, packages: 'external', format: 'esm', platform: 'node' })
  const platform = await import(pathToFileURL(compiled))
  const dir = join(root, 'mcp/compositions/asset-discovery')
  await mkdir(dir, { recursive: true })
  await cp(join(packageRoot, 'versions', config.published.flowDigest), join(dir, 'versions', config.published.flowDigest), { recursive: true })
  const catalog = join(root, 'mcp/compositions.json')
  const draftFixture = process.env.ASSET_DISCOVERY_FIXTURE_DRAFT === '1'
  let entry = config
  await writeFile(catalog, JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  if (draftFixture) {
    for (const path of ['src', 'flow.json']) await cp(join(packageRoot, path), join(dir, path), { recursive: true })
    const published = { ...config.published, flowDigest: platform.freezeLfxBundle(root, config.id, config.published) }
    assert.notEqual(published.flowDigest, config.published.flowDigest)
    entry = structuredClone(config)
    platform.publishCompositionVersion(entry, published)
    assert.notEqual(entry.publishedVersionId, config.publishedVersionId)
    await writeFile(catalog, JSON.stringify({ schema_version: '1.0', compositions: [entry] }))
  }

  const calls = []
  const read = Promise.withResolvers()
  t.after(() => read.resolve())
  const task = status => `{"id":${taskId},"status":"${status}","total":3,"doneCount":3,"adoptedCount":0,"pendingCount":1,"unreachableCount":2,"coverageJson":${JSON.stringify(`{"previewTaskId":${previewId},${JSON.stringify(scope).slice(1)}`)}}`
  const soc = Object.assign(async (source, operation, args, signal, expected) => {
    assert.equal(source, 'ai-soc-master'); assert.equal(expected, 'fixture-soc'); signal.throwIfAborted()
    calls.push([operation, args])
    let data
    switch (operation) {
      case op.plan:
        assert.deepEqual(args, scope)
        data = `{"taskId":${previewId},"stage":"preview","previewHash":"${testHash}",${JSON.stringify(scope).slice(1)}`
        break
      case op.scope:
        assert.deepEqual(args, { taskId: previewId })
        data = `{"taskId":${previewId},"stage":"preview","canStart":true,"requiresConfirmation":true,"previewHash":"${testHash}",${JSON.stringify(scope).slice(1)}`
        break
      case op.start:
        assert.deepEqual(args, { taskId: previewId, body: { previewHash: testHash } })
        data = `{"taskId":${taskId},"task":${task('running')}}`
        break
      case op.task:
        assert.deepEqual(args, { taskId })
        await read.promise
        data = `{"task":${task('done')},"findings":[{"findingId":${findingId},"taskId":${taskId},"ip":"192.0.2.2","alive":1,"identifyStatus":"identified"}]}`
        break
      default: assert.fail(`unexpected operation ${operation}`)
    }
    return { content: [{ type: 'text', text: `{"code":200,"data":${data}}` }] }
  }, { fingerprint: () => 'fixture-soc' })
  const workflow = platform.lfxWorkflow(root, 'asset-discovery', create(soc), soc)
  const options = { compositionsFile: catalog, extension: { workflows: { 'asset-discovery': workflow } },
    servers: () => [{ id: 'ai-soc-master', specUrl: 'http://soc-fixture.invalid/openapi.json' }] }
  let gateway = platform.createMcpGatewayFetchHandler(root, platform.createMcpHandler(root, options))
  let seq = 0
  const rpc = async (method, params, signal) => {
    const request = new Request('http://composition-fixture.invalid/mcp', { method: 'POST', signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) })
    const response = await gateway(request)
    assert.equal(response.status, 200)
    return response.json()
  }
  const call = (name, args, execution, signal) => rpc('tools/call', { name, arguments: args,
    ...(execution && { _meta: { harness: { execution: { execution_id: execution } } } }) }, signal)
  const status = id => call(tool.run, { run_id: id })
  const artifact = id => call(tool.artifact, { run_id: id, artifactId: 'discovery' })

  const listed = await rpc('tools/list')
  assert.ok(Object.values(tool).every(name => listed.result.tools.some(entry => entry.name === name)))
  const notStarted = await call(tool.start, { ...input, autoAdopt: true }, 'fixture-invalid')
  assert.equal(notStarted.result.isError, true)
  assert.deepEqual(calls, [])
  const deadline = new AbortController()
  const accepted = await call(tool.start, input, 'fixture-first', deadline.signal)
  const { run_id: first, status: firstStatus } = envelope(accepted).result
  assert.equal(firstStatus, 'accepted')
  deadline.abort()
  const second = envelope(await call(tool.start, input, 'fixture-second')).result.run_id
  const third = envelope(await call(tool.start, input, 'fixture-third')).result.run_id
  assert.equal(envelope(await status(third)).result.status, 'accepted')
  const absentEarly = await artifact(first)
  assert.equal(absentEarly.result.isError, true)
  assert.match(absentEarly.result.content[0].text, /尚未生成/u)
  await waitUntil(() => calls.filter(([name]) => name === op.task).length, n => n === 2)
  gateway = platform.createMcpGatewayFetchHandler(root, platform.createMcpHandler(root, options))
  const afterReconnect = await status(first)
  assert.equal(envelope(afterReconnect).result.status, 'running')
  assert.equal(envelope(afterReconnect).result.run_id, first)
  assert.equal(envelope(await status(third)).result.status, 'accepted')
  assert.equal(calls.filter(([name]) => name === op.start).length, 2, '排队的第三个运行尚未执行')
  assert.deepEqual(envelope(await status(first)), envelope(afterReconnect))
  read.resolve()
  const finished = await waitUntil(() => status(first), value => envelope(value).result.status === 'completed')
  const done = envelope(finished).result
  assert.equal(done.result.status, 'completed')
  assert.equal(done.result.summary.taskId, taskId)
  assert.equal(done.result.summary.previewTaskId, previewId)
  assert.deepEqual(Object.keys(done.artifacts[0]).sort(), ['bytes', 'contentType', 'filename', 'id'])
  const terminalEvidence = await call(tool.details, { run_id: first, node_id: 'root/observe/evidence-terminal' })
  const [terminal] = envelope(terminalEvidence).result.items
  assert.equal(terminal.stage, 'terminal')
  assert.equal(terminal.status_observed, 'done')
  assert.equal(terminal.taskId, taskId)
  assert.equal(terminal.previewTaskId, previewId)
  assert.equal(terminal.previewHash, undefined)
  assert.ok(done.detail_nodes.discovery.includes('root/observe/evidence-terminal'))
  const checkpoint = done.progress.discovery.find(item => item.stage === 'terminal')
  assert.equal(checkpoint.taskId, taskId)
  assert.equal(checkpoint.previewTaskId, previewId)
  assert.equal(checkpoint.status_observed, 'done')
  assert.ok(Date.parse(checkpoint.observed_at) <= Date.parse(done.finished_at))
  assert.equal(checkpoint.previewHash, undefined)
  if (draftFixture) assert.deepEqual(checkpoint.counts, { total: 3, doneCount: 3, adoptedCount: 0, pendingCount: 1, unreachableCount: 2 })
  else assert.equal(checkpoint.counts, undefined, '旧冻结包未记录计数时不能猜测')
  const rawArtifact = await artifact(first)
  const payload = envelope(rawArtifact).result, body = JSON.parse(payload.body)
  assert.equal(Buffer.byteLength(payload.body), done.artifacts[0].bytes)
  assert.equal(body.run_id, first)
  assert.equal(body.taskId, taskId)
  assert.equal(body.previewTaskId, previewId)
  assert.equal(body.facts.findings[0].findingId, findingId)
  assert.equal(body.facts.findings[0].taskId, taskId)
  assert.equal(body.autoAdopt, false)
  assert.equal(body.completion.complete, true)
  assert.ok(!payload.body.includes(testHash))
  for (const id of [second, third]) await waitUntil(() => status(id), value => envelope(value).result.status === 'completed')
  const before = structuredClone(calls)
  assert.deepEqual(envelope(await status(first)), envelope(finished))
  assert.deepEqual(envelope(await artifact(first)), envelope(rawArtifact))
  assert.equal(envelope(await call(tool.start, input, 'fixture-first')).result.run_id, first)
  assert.deepEqual(calls, before)
  assert.deepEqual(Object.fromEntries(Object.values(op).map(name => [name, calls.filter(([operation]) => operation === name).length])),
    { [op.plan]: 3, [op.scope]: 6, [op.start]: 3, [op.task]: 3 })
  const runDir = join(root, 'mcp/.local/runs')
  const original = JSON.parse(await readFile(join(runDir, `${first}.json`), 'utf8'))
  const orphan = 'run-00000000-0000-4000-8000-000000000008'
  await writeFile(join(runDir, `${orphan}.json`), JSON.stringify({ ...original, run_id: orphan, status: 'running', result: undefined, artifacts: [] }))
  const interrupted = await status(orphan)
  assert.equal(envelope(interrupted).result.status, 'interrupted')
  assert.match(envelope(interrupted).result.error, /不自动重放/u)
  assert.equal((await artifact(orphan)).result.isError, true)
  assert.deepEqual(calls, before)

  const tooLarge = 'run-00000000-0000-4000-8000-000000000009'
  const largeBody = JSON.stringify({ ...body, run_id: tooLarge,
    facts: { ...body.facts, findings: [{ ...body.facts.findings[0], fixtureDetail: '资料𠮷'.repeat(60_000) }] } })
  await writeFile(join(runDir, `${tooLarge}.json`), JSON.stringify({ ...original, run_id: tooLarge,
    result: { ...original.result, run_id: tooLarge }, artifacts: [{ id: 'discovery', ...payload, body: largeBody }] }))
  const largeSummary = await status(tooLarge)
  assert.equal(envelope(largeSummary).result.result.complete, true)
  assert.equal(envelope(largeSummary).result.artifacts[0].bytes, Buffer.byteLength(largeBody))
  assert.equal(envelope(await artifact(tooLarge)).result.body, largeBody)

  // 用实际平台 MCP HTTP 客户端收到超限回执；仅监听 OS 分配的回环端口，再转给相同原生 handler。
  const listener = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const reply = await gateway(new Request('http://composition-fixture.invalid/mcp', { method: req.method, body: Buffer.concat(chunks) }))
    const bytes = Buffer.from(await reply.arrayBuffer())
    res.writeHead(reply.status, { 'content-type': 'application/json', 'content-length': bytes.length }).end(bytes)
  })
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
  t.after(() => { listener.closeAllConnections(); listener.close() })
  assert.notEqual(listener.address().port, 46000)
  const upstream = platform.createMcpHandler(root, { stateFile: join(root, 'isolated-mcp-state.json') })
  assert.equal((await upstream('registerMcp', { id: 'fixture-composition', endpointUrl: `http://127.0.0.1:${listener.address().port}` })).ok, true)
  const throughMcp = (toolName, run_id, page = {}) => upstream('callTool', { connectionId: 'fixture-composition', toolName,
    arguments: { run_id, ...(toolName === tool.artifact && { artifactId: 'discovery', ...page }) } })
  const oversized = await throughMcp(tool.artifact, tooLarge)
  assert.equal(oversized.ok, false)
  assert.match(oversized.error.message, /上游响应过大/u)
  assert.equal((await throughMcp(tool.artifact, first)).ok, true)
  assert.equal((await throughMcp(tool.run, tooLarge)).ok, true)
  const expectedSha = createHash('sha256').update(largeBody).digest('hex')
  let offset = 0, pageCount = 0
  const pieces = []
  while (offset !== null) {
    const reply = await throughMcp(tool.artifact, tooLarge, { offset })
    assert.equal(reply.ok, true, JSON.stringify(reply.error))
    assert.equal(reply.value.isError, false, reply.value.content[0].text)
    const part = JSON.parse(reply.value.content[0].text).result
    assert.deepEqual({ filename: part.filename, contentType: part.contentType }, { filename: payload.filename, contentType: payload.contentType })
    const size = Buffer.byteLength(part.body)
    assert.ok(size > 0 && size <= 16 * 1024)
    assert.deepEqual(part.page, { offset, next_offset: offset + size < Buffer.byteLength(largeBody) ? offset + size : null,
      total_bytes: Buffer.byteLength(largeBody), sha256: expectedSha })
    pieces.push(part.body)
    offset = part.page.next_offset
    assert.ok(++pageCount <= 50)
  }
  assert.ok(pageCount > 1)
  assert.equal(pieces.join(''), largeBody)
  assert.equal(createHash('sha256').update(pieces.join('')).digest('hex'), expectedSha)
  const partialChar = Buffer.from(largeBody).indexOf('𠮷') + 1
  const invalidPage = await throughMcp(tool.artifact, tooLarge, { offset: partialChar })
  assert.equal(invalidPage.value.isError, true)
  assert.match(invalidPage.value.content[0].text, /UTF-8 字符边界/u)
  assert.deepEqual(calls, before)

  await mkdir(join(root, 'config'), { recursive: true })
  const auth = 'http://auth-fixture.invalid'
  await writeFile(join(root, 'config/business-access.json'), JSON.stringify({ schemaVersion: 1, enabled: true,
    agents: [{ agentId: 'soc-fixture', enabled: true, actions: ['*'], subjects: ['a', 'b'], sourceDigest: 'fixed' }],
    authentication: { endpoint: `${auth}/authenticate` }, identityTrust: { endpoint: `${auth}/trust` } }))
  const control = platform.getBusinessControl(root)
  const binding = { workspaceId: 'workspace-fixture', agentId: 'soc-fixture', instanceId: 'fixture', runtimeGeneration: 'one', sourceDigest: 'fixed' }
  control.registerInstance(binding)
  control.recordAgentAuthentication(binding)
  const snapshot = control.issueSnapshot(binding.instanceId)
  assert.equal(control.acknowledge(binding.instanceId, snapshot.restrictionVersion, snapshot.leaseId), true)
  const sessions = ['a', 'b'].map(subject => {
    const expiresAt = new Date(Date.now() + 60_000).toISOString()
    return control.bindSession(control.createContext({ subject: { kind: 'human', id: subject, identitySource: auth }, expiresAt,
      evidence: { issuer: auth, method: 'fixture', externalSubject: subject, expiresAt, verifiedAt: new Date().toISOString() } }, binding), `session-fixture-${subject}`)
  })
  const permitted = await platform.withBusinessContext(sessions[0], async () => {
    control.bindResource(sessions[0], { kind: 'run', id: first })
    return [await status(first), await artifact(first)]
  })
  assert.equal(envelope(permitted[0]).result.run_id, first)
  assert.equal(JSON.parse(envelope(permitted[1]).result.body).run_id, first)
  const forbidden = await platform.withBusinessContext(sessions[1], async () => [await status(first), await artifact(first)])
  const noContext = [await status(first), await artifact(first)]
  for (const result of [...forbidden, ...noContext]) {
    assert.equal(result.result.isError, true)
    assert.ok(!result.result.content[0].text.includes('discovery.json'))
  }
  assert.deepEqual(calls, before)
  if (process.env.ASSET_DISCOVERY_WIRE === '1') {
    console.log(JSON.stringify({ notStarted, accepted, absentEarly, afterReconnect, finished, rawArtifact,
      interrupted, largeSummary, oversized, forbidden, noContext, calls: calls.map(([name, args]) =>
        [name, name === op.start ? { taskId: args.taskId, body: { previewHash: '[redacted]' } } : args]) }))
  }
})
