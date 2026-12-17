import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import test from 'node:test'
import { renderArtifacts as acceptedReport } from '../../shared/security-report-acceptance/inspection.ts'

const assetRoot = fileURLToPath(new URL('../../..', import.meta.url))
const program = process.env.HEP_PROGRAM_ROOT ?? resolve(assetRoot, '../../harness-engineering-platform')
const baseline = 'inspection-baseline'
const reachability = 'inspection-reachability'
const vulnerabilities = 'inspection-vulnerabilities'
const routine = 'inspection-routine'
const deep = 'inspection-deep'
const ids = [baseline, reachability, vulnerabilities, routine, deep]
const previousVersions = new Map([
  [baseline, 'e4dd7c70914257a879a856491fbcade4deb9aa5ee1bbdcde7cc9bd517e0306d3'],
  [reachability, 'f01d952b24d7125d801379765f06a0cb34ee88243fbea4ed184a241575161886'],
  [vulnerabilities, 'b50fc27c711b4ea910da3bf043fb874422662e787c25b89f976096ca7cd28ed7'],
  [routine, 'e62786d46fdfc3ec44c79d6de4159d19cce093a83fa9980828a8649f26dbafb7'],
  [deep, '165c57cf45efa2f494e8f6b749d55e56a01e0247d349afe0b50d1a6117b26866'],
])
const firstAsset = { assetId: 1001, ip: '192.0.2.41', hostname: '巡检样机甲', assetType: 'host', online: 'online' }
const secondAsset = { assetId: 1002, ip: '192.0.2.42', hostname: '巡检样机乙', assetType: 'host', online: 'offline' }
const assets = new Map([firstAsset, secondAsset].map(item => [item.assetId, item]))

function sourceFixture({ noRules = false, blocked, mode = 'findings', readFailure = false, blockVulnerabilities } = {}) {
  const calls = []
  const invoke = async (connection, operation, args, signal, expected) => {
    signal.throwIfAborted()
    calls.push({ connection, operation, args, expected })
    switch (operation) {
      case 'get_soc_asset_by_asset_id':
        return { code: 0, data: assets.get(args.assetId) }
      case 'get_admin_baseline_report_latest':
        if (blocked) {
          blocked.resolve()
          await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
        }
        if (readFailure) return { code: 500, message: '样例基线报告未返回' }
        return { data: { assetId: args.assetId, templateId: 5,
          run: { assetId: args.assetId, templateId: 5, passFlag: args.assetId === 1001 ? '1' : '0' } } }
      case 'get_admin_baseline_readiness':
        return { data: { assetId: args.assetId, templateId: 5, templateScopeMatched: true, memberCount: 1,
          applicableCount: 1, coverageReason: 'APPLICABLE_ITEMS_PRESENT',
          items: [{ itemId: 11, applicable: true, applicabilityReason: 'MATCHED' }] } }
      case 'get_graph_compliance_rules':
        return { rows: noRules ? [] : [{ id: 12, name: '只读样例规则', ruleType: 'REQUIRED', enabled: true,
          sourceSelector: { scope: 'ALL' }, destSelector: { scope: 'ALL' } }] }
      case 'get_reachability_path_by_ip':
        return { data: { reachable: true, verdict: 'REACHABLE', routeOnlyPath: [21, 22] } }
      case 'get_reachability_acl_hit':
        return { data: { hops: [{ deviceId: 21, verdict: 'PERMIT' }, { deviceId: 22, verdict: 'NO_TRANSIT_FILTER' }] } }
      case 'get_soc_asset_registration_children': {
        const direct = args.assetId === firstAsset.assetId ? [2001, 2002] : [3001]
        const child = direct[args.page - 1]
        const rows = child && (mode !== 'partial' || args.page === 1)
          ? [{ assetId: child, hostAssetId: args.assetId }] : []
        return { structuredContent: { code: 200, data: { total: direct.length, rows } } }
      }
      case 'get_soc_asset_vulnerabilities': {
        if (blockVulnerabilities) {
          blockVulnerabilities.resolve()
          await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
        }
        const rows = mode === 'empty' || args.assetId === 2002 || args.assetId === 3001 || args.assetId === secondAsset.assetId
          ? [] : [{ cveId: 'CVE-fixture-1', version: String(args.assetId) }, { severity: 'low', title: '<巡检样例>' }]
        return { content: [{ type: 'text', text: JSON.stringify({ code: 0, data: { records: rows } }) }] }
      }
      default:
        assert.fail(`巡检发出了未预期的上游操作：${operation}`)
    }
  }
  invoke.fingerprint = connection => `fixture:${connection}`
  return { calls, invoke }
}

const load = file => import(pathToFileURL(join(program, 'packages/host/hep-mcp', file)).href)

async function candidateWorkspace(t) {
  const [{ activateCompositionCatalog, readCompositions, publishCompositionVersion, writeCompositions },
    { loadFrozenLfxBundle }, { persistLfxBundle, lfxDependencies }, { workspaceScratchDirectory },
    { prepareCompositionCandidate, resolveComposition }, { validateCompositionValue }] = await Promise.all([
    load('contracts/composition-catalog.ts'), load('contracts/lfx-frozen-assets.ts'), load('src/lfx-assets.ts'),
    import(pathToFileURL(join(program, 'packages/host/hep-context/contracts/paths.ts')).href),
    load('src/composition-version.ts'), load('contracts/composition-contract.ts'),
  ])
  const source = readCompositions(join(assetRoot, 'mcp/compositions.json'))
  const catalog = { ...source.catalog, compositions: source.catalog.compositions.filter(item => ids.includes(item.id)) }
  assert.equal(catalog.compositions.length, ids.length)
  const root = mkdtempSync(join(workspaceScratchDirectory(assetRoot, 'work'), 'test-lfx-inspection-python-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const historical = new Map()
  for (const entry of catalog.compositions) {
    const previous = entry.versions?.find(item => item.versionId === previousVersions.get(entry.id))
    assert.ok(previous, '须保留迁移前经过确认的巡检版本')
    const config = previous.config
    entry.published = { ...config, publishedAt: previous.publishedAt }
    entry.publishedVersionId = previous.versionId
    const bundle = loadFrozenLfxBundle(assetRoot, config.workflow, config.flowDigest, source.catalog)
    const digest = persistLfxBundle(root, config.workflow, bundle, catalog)
    assert.equal(digest, config.flowDigest)
    assert.ok(bundle.typescript, '对照须执行迁移前的冻结实现')
    historical.set(entry.id, { config, path: join(root, 'mcp/compositions', config.workflow, 'versions', digest, 'bundle.json') })
    const directory = join(root, 'mcp/compositions', config.workflow)
    cpSync(join(assetRoot, 'mcp/compositions', config.workflow, 'flow.json'), join(directory, 'flow.json'))
    cpSync(join(assetRoot, 'mcp/compositions', config.workflow, 'src'), join(directory, 'src'), { recursive: true })
  }
  mkdirSync(join(root, 'mcp/shared'), { recursive: true })
  cpSync(join(assetRoot, 'mcp/shared/inspection'), join(root, 'mcp/shared/inspection'), { recursive: true })
  const template = 'mcp/shared/security-report-acceptance/inspection-template.generated.json'
  mkdirSync(join(root, 'mcp/shared/security-report-acceptance'))
  cpSync(join(assetRoot, template), join(root, template))
  const catalogFile = join(root, 'mcp/compositions.json')
  writeFileSync(catalogFile, JSON.stringify({ schema_version: '2.0', compositions: [] }))
  const { revision } = writeCompositions(catalogFile, catalog, readCompositions(catalogFile).revision)
  return { root, historical, catalog, catalogFile, revision, activateCompositionCatalog, readCompositions, lfxDependencies,
    prepareCompositionCandidate, publishCompositionVersion, resolveComposition, validateCompositionValue }
}

const withoutObservations = value => {
  if (Array.isArray(value)) return value.map(withoutObservations)
  if (!value || typeof value !== 'object') return value
  const timestamps = /(?:^generated_at$|^frozen_at$|_observed_at$|^observed_at$|_frozen_at$)/
  return Object.fromEntries(Object.entries(value).filter(([key]) => !timestamps.test(key))
    .map(([key, item]) => [key, withoutObservations(item)]))
}

async function execute(state, config, input, options = {}) {
  const fixture = sourceFixture(options), progress = []
  const resolved = await state.resolveComposition(state.root, config, state.catalog, { lfxAdapter: fixture.invoke }, { published: true })
  const checked = state.validateCompositionValue(resolved.contract, 'input', input)
  const workflow = resolved.workflow
  const signal = options.signal ?? AbortSignal.timeout(40_000)
  const call = async action => action()
  const snapshot = await workflow.prepare(checked, config, signal, { call })
  const context = { runId: 'run-inspection-python-parity', nodeId: 'root', signal, shared: snapshot, call,
    progress(value) { progress.push({ nodeId: this.nodeId, ...value }) },
    map(items, action) { return Promise.all(items.map(action)) } }
  const result = await workflow.execute(checked, config, context)
  state.validateCompositionValue(resolved.contract, 'output', result)
  const artifacts = await workflow.artifacts(result, { runId: context.runId, shared: snapshot, config })
  return { snapshot, result, artifacts, calls: fixture.calls, contract: resolved.contract,
    completed: progress.filter(item => item.status === 'completed').map(item => item.nodeId).sort() }
}

function comparableCalls(calls) {
  return calls.map(({ expected: _expected, ...call }) => JSON.stringify(call)).sort()
}

function pinCandidateChildren(state, id, published) {
  const path = join(state.root, 'mcp/compositions', id, 'flow.json')
  const flow = JSON.parse(readFileSync(path, 'utf8'))
  for (const node of flow.data.nodes) {
    if (node.data.type !== 'HepChild') continue
    const template = node.data.node.template
    template.version_id.value = published.get(template.composition_id.value)
    assert.match(template.version_id.value, /^[a-f0-9]{64}$/)
  }
  writeFileSync(path, JSON.stringify(flow))
}

async function freezeCandidates(state) {
  const published = new Map()
  const candidates = new Map()
  for (const id of ids) {
    const entry = state.catalog.compositions.find(item => item.id === id)
    if (id === routine || id === deep) pinCandidateChildren(state, id, published)
    const { flowDigest: _digest, publishedAt: _published, ...draft } = entry.published
    const candidate = await state.resolveComposition(state.root, draft, state.catalog, { lfxAdapter: sourceFixture().invoke },
      { candidate: true, publishing: true })
    assert.equal(candidate.bundle.schemaVersion, 2)
    assert.equal(candidate.bundle.typescript, undefined)
    assert.ok(Object.keys(candidate.bundle.modules).length >= 4)
    state.prepareCompositionCandidate(state.root, candidate, state.catalog)
    state.publishCompositionVersion(entry, candidate.config)
    published.set(id, entry.publishedVersionId)
    candidates.set(id, { config: entry.published, versionId: entry.publishedVersionId, bundle: candidate.bundle })
  }
  const childKeys = id => Object.keys(candidates.get(id).bundle.children).sort()
  for (const [parent, children] of [[routine, [baseline, reachability]], [deep, [routine, vulnerabilities]]]) {
    assert.deepEqual(childKeys(parent), children.map(id => `${id}:${published.get(id)}`).sort())
  }
  return candidates
}

function assertReports(current, reference, parent) {
  assert.deepEqual(current.artifacts.map(({ body: _body, ...meta }) => meta),
    reference.artifacts.map(({ body: _body, ...meta }) => meta))
  const details = items => withoutObservations(JSON.parse(items.find(item => item.id === 'details').body))
  assert.deepEqual(details(current.artifacts), details(reference.artifacts))
  for (const id of ['report', 'chat', ...(parent ? ['markdown'] : [])]) {
    assert.match(current.artifacts.find(item => item.id === id).body, /run-inspection-python-parity/)
    const object = current.result.kind === 'reachability' ? /192\.0\.2\.41/ : /巡检样机甲/
    assert.match(current.artifacts.find(item => item.id === id).body, object)
  }
  if (!parent) return
  const report = current.artifacts.find(item => item.id === 'report').body
  const expected = acceptedReport(reference.result, reference.artifacts).find(item => item.id === 'report').body
  const island = /(<script\b[^>]*id="inspection-data"[^>]*>)([\s\S]*?)(<\/script>)/
  assert.equal(report.replace(island, '$1$3'), expected.replace(island, '$1$3'))
  assert.deepEqual(withoutObservations(JSON.parse(island.exec(report)[2])), withoutObservations(JSON.parse(island.exec(expected)[2])))
}

function assertParity(current, reference, parent) {
  assert.deepEqual(current.contract, reference.contract)
  assert.deepEqual(withoutObservations(current.result), withoutObservations(reference.result))
  assert.deepEqual(current.completed, reference.completed)
  assert.deepEqual(comparableCalls(current.calls), comparableCalls(reference.calls))
  assertReports(current, reference, parent)
}

async function assertCancellation(state, config, gateName) {
  const blocked = Promise.withResolvers()
  const controller = new AbortController()
  const running = execute(state, config, { scope: { assetIds: [...assets.keys()] } }, { [gateName]: blocked, signal: controller.signal })
  try {
    await Promise.race([blocked.promise, running.then(() => assert.fail('未等待运行中的只读查询'))])
    controller.abort(new Error('取消巡检样例'))
    await assert.rejects(running, /取消巡检样例/)
  } finally {
    controller.abort()
  }
}

test('五项巡检按纯 Python 子版本冻结，原生执行保留同 Run 范围、来源与报告', {
  timeout: 180_000, skip: !process.env.HEP_LFX_PYTHON,
}, async t => {
  const state = await candidateWorkspace(t)
  const previous = structuredClone(state.catalog)
  const candidates = await freezeCandidates(state)
  const partialPublication = structuredClone(state.catalog)
  const earlierDeep = previous.compositions.find(entry => entry.id === deep)
  const currentDeep = partialPublication.compositions.find(entry => entry.id === deep)
  currentDeep.publishedVersionId = earlierDeep.publishedVersionId
  currentDeep.published = earlierDeep.published
  const dependencies = config => state.lfxDependencies(state.root, config)
  assert.throws(() => state.activateCompositionCatalog(state.catalogFile, partialPublication, state.revision, dependencies), /未发布所选版本/)
  assert.equal(state.readCompositions(state.catalogFile).revision, state.revision)
  const saved = state.activateCompositionCatalog(state.catalogFile, state.catalog, state.revision, dependencies)
  const reread = state.readCompositions(state.catalogFile)
  assert.equal(reread.revision, saved.revision)
  assert.deepEqual(reread.catalog.compositions.map(entry => [entry.id, entry.publishedVersionId]),
    state.catalog.compositions.map(entry => [entry.id, candidates.get(entry.id).versionId]))
  const input = { scope: { assetIds: [...assets.keys()] } }
  for (const [id, { config }] of candidates) {
    const after = await execute(state, config, input)
    assert.equal(after.result.status, 'completed')
    assert.equal(after.result.kind, id.slice('inspection-'.length))
    assert.deepEqual(after.result.scope.assetIds, [...assets.keys()])
    assert.ok(after.calls.every(call => call.expected === `fixture:${call.connection}`))
    assert.equal(after.calls.filter(call => call.operation === 'get_soc_asset_by_asset_id').length, assets.size)
    assert.ok(after.completed.includes('root/summary'))
    assert.equal(JSON.parse(after.artifacts.find(item => item.id === 'details').body).run_id, after.result.run_id)
    const original = state.historical.get(id)
    if (original) {
      const historicalSha = createHash('sha256').update(readFileSync(original.path)).digest('hex')
      assertParity(after, await execute(state, original.config, input), id === routine || id === deep)
      assert.equal(createHash('sha256').update(readFileSync(original.path)).digest('hex'), historicalSha)
    }
    t.diagnostic(`${id} ${candidates.get(id).versionId} ${config.flowDigest}`)
  }
  for (const id of [routine, deep]) {
    const next = candidates.get(id).config
    const pair = { ...input, ruleTypes: ['REQUIRED'], reachability: { srcIp: firstAsset.ip, dstIp: secondAsset.ip, port: 443, protocol: 'tcp' } }
    const explicit = await execute(state, next, pair)
    assert.deepEqual(explicit.result.scope.ruleTypes, ['REQUIRED'])
    assert.ok(explicit.calls.every(call => call.operation !== 'get_graph_compliance_rules'))
    assert.ok(explicit.calls.some(call => call.operation === 'get_reachability_path_by_ip'))
    const original = state.historical.get(id)
    if (original) assertParity(explicit, await execute(state, original.config, pair), true)
    await assert.rejects(execute(state, next, input, { noRules: true }), /REACHABILITY_INPUT_REQUIRED/)
    await assertCancellation(state, next, id === routine ? 'blocked' : 'blockVulnerabilities')
  }
  const partial = await execute(state, candidates.get(deep).config, input, { mode: 'partial', readFailure: true })
  assert.equal(partial.result.execution_status, 'completed')
  assert.equal(partial.result.status, 'incomplete')
  const checks = partial.result.checks
  assert.equal(checks.baseline.status, 'incomplete')
  assert.equal(checks.reachability.status, 'completed')
  assert.equal(checks.vulnerabilities.status, 'incomplete')
  assert.match(checks.vulnerabilities.items[0].errors[0], /子资产分页不完整/)
  assert.deepEqual(checks.vulnerabilities.items[0].findings.map(item => item.sourceAssetIds), [[1001, 2001], [1001, 2001]])
  assert.equal(checks.vulnerabilities.items[1].message, '没有漏洞')
  assert.deepEqual(checks.vulnerabilities.items[1].sources.map(item => [item.assetId, item.hostAssetId, item.records]),
    [[1002, undefined, 0], [3001, 1002, 0]])
  assertReports(partial, partial, true)
  const original = state.historical.get(deep)
  if (original) assertParity(partial, await execute(state, original.config, input, { mode: 'partial', readFailure: true }), true)
})
