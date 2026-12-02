import { assetAlertsFlow } from '@hep-extension/asset-alerts'
import { compositionSequencePolicy, compositionStageContract, seedThreatCompositions } from '@hep-extension/composition-templates'
import { diagnosticProposalPrompt } from '@hep-extension/diagnostic-proposal-prompt'
import { COMPOSITION_SERVICE_ID } from '@harness-platform/mcp/compositions'
import { createThreatRuntime } from './threat/index.ts'
import { createNativeThreatServices } from './threat-services.ts'
import { createThreatExchange } from './threat-exchange.ts'
import { threatCompositionAdapter } from './threat-composition-adapter.ts'
import { createSoc } from '@harness-platform/mcp/soc'
import { diagnosticProposalService } from '@harness-platform/mcp/diagnostic-proposal-service'
import workflowFactories from '@mcp/workflows'
import type { CompositionExtension } from '@harness-platform/mcp/extension'
declare const __MCP_BUILD_DIGEST__: string
declare const __WORKFLOW_DIGESTS__: Record<string, string>

export const name = 'security-operations-compositions'
export const inject = ['platformMcp', 'llm', 'settingsController']

export async function apply(ctx: any) {
  const root = process.env.HARNESS_ASSET_ROOT
  if (!root) throw new Error('未设置 HARNESS_ASSET_ROOT')
  const extension: CompositionExtension = ctx.platformMcp.compositionExtension
  if (extension.id) throw new Error('组合编排业务扩展已登记')
  const dispatch = (request: any, signal?: AbortSignal) => ctx.platformMcp.dispatch(request, signal)
  const servers = () => ctx.platformMcp.servers.get()
  const nativeSoc = createSoc(dispatch, servers)
  const exchange = createThreatExchange()
  const soc = Object.assign(nativeSoc, threatCompositionAdapter(dispatch, nativeSoc.fingerprint, ctx.llm), exchange, {
    propose: diagnosticProposalService(ctx.llm,
      () => ctx.settingsController.describe().namespaces.find((item: any) => item.ns === 'agent-default-model')?.value, diagnosticProposalPrompt),
  })
  const workflows = Object.fromEntries(Object.entries(workflowFactories)
    .map(([id, create]) => [id, { ...create(soc), sourceDigest: __WORKFLOW_DIGESTS__[id] }]))
  const threat = createThreatRuntime(root, createNativeThreatServices(root, dispatch, ctx.llm,
    () => ctx.settingsController.describe().namespaces.find((item: any) => item.ns === 'agent-default-model')?.value, servers))
  ctx.effect(() => {
    if (extension.id) throw new Error('组合编排业务扩展已登记')
    const registration = { id: name, exchangeWorkflow: exchange.exchangeWorkflow, sourceDigest: __MCP_BUILD_DIGEST__, threat, lfxAdapter: soc, workflows,
      flow: assetAlertsFlow, sequencePolicy: compositionSequencePolicy, stageContract: compositionStageContract,
      seed: seedThreatCompositions.bind(undefined, COMPOSITION_SERVICE_ID) }
    Object.assign(extension, registration)
    return () => { for (const key of Object.keys(registration) as (keyof typeof registration)[]) delete extension[key] }
  })
}
