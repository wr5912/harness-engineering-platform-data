import { assetAlertsFlow } from '@hep-extension/asset-alerts'
import { diagnosticProposalPrompt } from '@hep-extension/diagnostic-proposal-prompt'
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
  const extension: CompositionExtension = ctx.platformMcp.compositionExtension
  if (extension.id) throw new Error('组合编排业务扩展已登记')
  const dispatch = (request: any, signal?: AbortSignal) => ctx.platformMcp.dispatch(request, signal)
  const servers = () => ctx.platformMcp.servers.get()
  const nativeSoc = createSoc(dispatch, servers)
  const soc = Object.assign(nativeSoc, threatCompositionAdapter(dispatch, nativeSoc.fingerprint), {
    propose: diagnosticProposalService(ctx.llm,
      () => ctx.settingsController.describe().namespaces.find((item: any) => item.ns === 'agent-default-model')?.value, diagnosticProposalPrompt),
  })
  const workflows = Object.fromEntries(Object.entries(workflowFactories)
    .map(([id, create]) => [id, { ...create(soc), sourceDigest: __WORKFLOW_DIGESTS__[id] }]))
  ctx.effect(() => {
    if (extension.id) throw new Error('组合编排业务扩展已登记')
    const registration = { id: name, sourceDigest: __MCP_BUILD_DIGEST__, lfxAdapter: soc, workflows, flow: assetAlertsFlow }
    Object.assign(extension, registration)
    return () => { for (const key of Object.keys(registration) as (keyof typeof registration)[]) delete extension[key] }
  })
}
