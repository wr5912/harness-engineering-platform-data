import assert from 'node:assert/strict'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = fileURLToPath(new URL('../../..', import.meta.url))
const program = process.env.HEP_PROGRAM_ROOT ?? fileURLToPath(new URL('../../../../../harness-engineering-platform', import.meta.url))
const host = path => import(pathToFileURL(join(program, 'packages/host/hep-mcp', path)).href)
const [{ readCompositions }, { resolveComposition }, { validateCompositionValue }, { createCompositionProviderRegistry }] = await Promise.all([
  host('contracts/composition-catalog.ts'), host('src/composition-version.ts'), host('contracts/composition-contract.ts'),
  host('src/composition-providers.ts'),
])
const { catalog } = readCompositions(join(root, 'mcp/compositions.json'))
const { published } = catalog.compositions.find(item => item.id === 'threat-judgement-report')

export const source = 'ai-soc-correlate'
export const list = 'get_correlate_incident_judgements'
export const report = 'get_correlate_incident_judgement_report'
export const input = { incident_id: 'INC-20260101-000000', judgement_id: '记录-A.01' }
export const html = ' \r\n<!DOCTYPE html><html lang="zh-CN"><title>模拟报告</title><p>仅离线样例𠮷</p></html>\r\n'
export const runId = 'run-00000000-0000-4000-8000-000000000001'
export const row = { incidentId: input.incident_id, judgementId: input.judgement_id }
export const resource = (text, mimeType) => ({ contents: [{ uri: 'https://fixture.invalid/resource', mimeType, text }] })
export const history = data => resource(JSON.stringify(data), 'application/json')
export const page = (rows, metadata = {}) => ({ code: 200, data: { records: rows, total: rows.length, ...metadata } })
export const toolText = data => ({ content: [{ type: 'text', text: JSON.stringify(data) }], isError: false })

export function fixture({ historyReply = history(page([row])), reportReply = resource(html, 'text/html'), describe, after, onRequest } = {}) {
  const requests = [], discovered = [], artifacts = [], progress = [], failures = [], controller = new AbortController()
  let fingerprint = 'offline-fingerprint'
  const adapter = Object.assign(async (id, operation, args, signal, expected) => {
    signal.throwIfAborted()
    assert.equal(id, source)
    assert.equal(expected, fingerprint)
    requests.push([operation, args])
    onRequest?.(operation, controller)
    after?.(operation, value => { fingerprint = value })
    const reply = operation === list ? historyReply : reportReply
    if (reply instanceof Error) throw reply
    return reply
  }, {
    fingerprint: id => { assert.equal(id, source); return fingerprint },
    async describe(id, operation, signal) {
      signal.throwIfAborted()
      assert.equal(id, source)
      discovered.push(operation)
      const key = operation === list ? 'incidentId' : 'judgementId'
      const description = { readonly: true, connection: id, operation, fingerprint,
        inputSchema: { type: 'object', additionalProperties: false, properties: { [key]: { type: 'string' } }, required: [key] } }
      return describe?.(description, operation) ?? description
    },
  })
  const providers = createCompositionProviderRegistry('historical-report-offline-fixture')
  providers.register({
    ...published.provider,
    contractVersion: 1,
    ownerId: 'historical-report-offline-fixture',
    lfxWorkflows: [published.workflow],
    runtime: { lfxAdapter: adapter },
  })
  const resolved = resolveComposition(root, published, catalog, { providerSnapshot: providers.snapshot }, { published: true })
  const context = { runId, nodeId: 'root', signal: controller.signal, call: fn => fn(),
    progress(value) {
      progress.push([this.nodeId, value.status])
      if (value.status === 'failed') failures.push([this.nodeId, value.error])
    }, stageArtifact: value => artifacts.push(value) }
  async function run(value = input, options = {}) {
    const { workflow, config, contract } = await resolved
    const checked = validateCompositionValue(contract, 'input', value)
    const selected = options.config ?? config
    context.shared = await workflow.prepare(checked, selected, context.signal, context)
    if (options.requested) context.shared.scope.requested = options.requested
    const result = await workflow.execute(checked, selected, context)
    validateCompositionValue(contract, 'output', result)
    return result
  }
  return { requests, discovered, context, artifacts, progress, failures, run }
}
