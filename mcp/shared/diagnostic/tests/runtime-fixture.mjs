import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'

const data = fileURLToPath(new URL('../../../../', import.meta.url))
const program = process.env.HARNESS_PROGRAM_ROOT
const platform = path => import(pathToFileURL(join(program, 'packages/host/hep-mcp', path)))
const { createCompositionProviderRegistry } = await platform('src/composition-providers.ts')
const { createRegistry, executeComposition } = await platform('src/executor.ts')
const { freezeLfxBundle } = await platform('src/lfx-authoring.ts')
const { publishCompositionVersion } = await platform('contracts/composition-catalog.ts')
const { workflowRuns } = await platform('contracts/workflow-runs.ts')

const idOfChild = 'troubleshooting-device-offline'
const idOfParent = 'troubleshooting-business-access'

function copy(root, path) {
  mkdirSync(dirname(join(root, path)), { recursive: true })
  copyFileSync(join(data, path), join(root, path))
}

function installFixture(root, id) {
  const own = `mcp/compositions/${id}`
  const source = `${own}/flow.json`
  const native = JSON.parse(readFileSync(join(data, source)))
  assert.equal(native.metadata.hep.typescript, undefined)
  const entries = [...Object.values(native.metadata.hep.modules), ...Object.values(native.metadata.hep.resources)]
  for (const path of [source, ...entries.map(item => item.startsWith('@mcp/shared/') ? item.slice(1) : `${own}/${item}`)]) copy(root, path)
  const { published: { flowDigest: _digest, implementation: _implementation, publishedAt: _published, ...draft } } = JSON.parse(readFileSync(join(data, own, 'composition.json')))
  return draft
}

export async function runtime(t, id, responses) {
  const root = mkdtempSync(join(tmpdir(), 'hep-python-diagnostic-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const draft = installFixture(root, id)
  const catalog = { schema_version: '2.0', compositions: [] }
  const workflows = [draft.workflow]
  if (id === idOfParent) {
    const child = installFixture(root, idOfChild), entry = { id: idOfChild }
    assert.deepEqual(child.provider, draft.provider)
    workflows.push(child.workflow)
    publishCompositionVersion(entry, { ...child, flowDigest: freezeLfxBundle(root, idOfChild, child) })
    catalog.compositions.push(entry)
    draft.options.fixedDependencies = [{ compositionId: idOfChild, versionId: entry.publishedVersionId }]
  }
  writeFileSync(join(root, 'mcp/compositions.json'), JSON.stringify(catalog))
  const registry = createRegistry(root), calls = []
  for (const serverId of ['master', 'graph', 'detect', 'event', 'ingest', 'response'].map(alias => `ai-soc-${alias}`)) {
    registry.mcp.set(serverId, { id: serverId, endpointUrl: 'http://127.0.0.1:1/mcp' })
  }
  const fingerprint = id => `synthetic:${id}`
  const adapter = Object.assign(async (server, operation, args, signal, expected) => {
    signal.throwIfAborted()
    assert.equal(expected, fingerprint(server))
    calls.push({ server, operation, args })
    assert.equal(typeof responses[operation], 'function', `夹具未声明的调用 ${server}/${operation}`)
    return responses[operation](args, server)
  }, { fingerprint, async describe(connection, operation) {
    assert.notEqual(operation, 'search_event_evidence', 'POST 查询不能作为普通 GET')
    return { connection, operation, readonly: true, inputSchema: { type: 'object' }, fingerprint: fingerprint(connection) }
  }, async catalog(_connection, operations) {
    return operations.map(name => ({ name, inputSchema: { type: 'object' }, httpOperation: { method: 'POST', path: '/event/evidence/search' } }))
  }, ...(responses.propose ? { propose: responses.propose, validateSchema: (_schema, value) => value && typeof value === 'object' } : {}) })
  const providers = createCompositionProviderRegistry('diagnostic-fixture')
  providers.register({ ...draft.provider, contractVersion: 1, ownerId: 'diagnostic-fixture',
    lfxWorkflows: workflows, runtime: { lfxAdapter: adapter } })
  registry.extension = { providerSnapshot: providers.snapshot }
  const store = workflowRuns(root)
  async function open(input) {
    const signal = AbortSignal.timeout(35_000)
    const accepted = await executeComposition(registry, root, draft, input, signal, catalog)
    assert.equal(accepted.ok, true, JSON.stringify(accepted.error))
    const id = accepted.result.run_id
    let record
    do {
      await delay(30, undefined, { signal })
      record = store.read(id)
    } while (record.status === 'accepted' || record.status === 'running')
    assert.equal(record.status, 'completed', JSON.stringify(record.error))
    return record
  }
  return { open, store, calls }
}

export function verifyFaultDelivery(store, runId) {
  const get = name => store.artifact(runId, name).body
  const details = JSON.parse(get('details'))
  const template = readFileSync(new URL('../fault-report.html', import.meta.url))
  const expected = JSON.parse(readFileSync(new URL('../fault-report-source.json', import.meta.url)))
  assert.equal(createHash('sha256').update(template).digest('hex'), expected.sha256)
  assert.deepEqual(details.report_template, expected)
  assert.equal(details.run_id, runId)
  for (const name of ['report', 'chat']) {
    const html = get(name)
    assert.ok(html.includes(`name="fault-template-source" content="${expected.commit}"`))
    assert.ok(html.includes(`name="report-template-sha256" content="${expected.sha256}"`))
    const model = JSON.parse(html.match(/<script id="fault-presentation-data" type="application\/json">(.*?)<\/script>/s)[1])
    assert.equal(model.report.run_id, runId)
    assert.deepEqual(model.report.field_checks, [], name + ' 缺少接续辅助探测的空字段')
    assert.ok(html.includes('data-topology-node'), name + ' 未加载故障图')
    if (name === 'chat') assert.ok(Buffer.byteLength(html) <= 256 * 1024)
  }
}
