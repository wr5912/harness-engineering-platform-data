import { assetAlertsFlow } from '@hep-extension/asset-alerts'
import { diagnosticProposalPrompt } from '@hep-extension/diagnostic-proposal-prompt'
import { threatCompositionAdapter } from './threat-composition-adapter.ts'
import { createSoc } from '@harness-platform/mcp/soc'
import { diagnosticProposalService } from '@harness-platform/mcp/diagnostic-proposal-service'
import workflowFactories from '@mcp/workflows'
import type { CompositionExtension, CompositionProviderRegistration } from '@harness-platform/mcp/extension'
declare const __MCP_BUILD_DIGEST__: string
declare const __WORKFLOW_DIGESTS__: Record<string, string>
declare const __COMPOSITION_PROVIDER__: Pick<CompositionProviderRegistration, 'namespace' | 'id' | 'contractVersion' | 'lfxWorkflows'>

export const name = 'security-operations-compositions'
export const inject = ['platformMcp', 'llm', 'settingsController']

export async function apply(ctx: any) {
  const dispatch = (request: any, signal?: AbortSignal) => ctx.platformMcp.dispatch(request, signal)
  const servers = () => ctx.platformMcp.servers.get()
  const nativeSoc = createSoc(dispatch, servers)
  const soc = Object.assign(nativeSoc, threatCompositionAdapter(dispatch, nativeSoc.fingerprint), {
    propose: diagnosticProposalService(ctx.llm,
      () => ctx.settingsController.describe().namespaces.find((item: any) => item.ns === 'agent-default-model')?.value, diagnosticProposalPrompt),
  })
  const workflows = Object.fromEntries(Object.entries(workflowFactories)
    .map(([id, create]) => [id, { ...create(soc), sourceDigest: __WORKFLOW_DIGESTS__[id] }]))
  const runtime = { id: name, sourceDigest: __MCP_BUILD_DIGEST__, lfxAdapter: soc, workflows, flow: assetAlertsFlow }
  ctx.effect(() => {
    if (ctx.platformMcp.registerCompositionProvider) return ctx.platformMcp.registerCompositionProvider({
      ...__COMPOSITION_PROVIDER__, version: `sha256:${__MCP_BUILD_DIGEST__}`, sourceDigest: __MCP_BUILD_DIGEST__, ownerId: name, runtime,
    })
    // 同一制品可由尚未切换登记接口的平台装载。
    const extension: CompositionExtension = ctx.platformMcp.compositionExtension
    if (extension.id) throw new Error('组合编排业务扩展已登记')
    Object.assign(extension, runtime)
    return () => { if (extension.workflows === workflows) for (const key of Object.keys(runtime) as (keyof typeof runtime)[]) delete extension[key] }
  })
}
