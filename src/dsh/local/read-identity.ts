import { symbols, type Context, type FiberState } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Config as ToolFsConfig } from '@deepseek-ai/dsh-tool-fs'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

// Cordis exposes Fiber.state, but the FiberState const enum is erased at runtime.
const activeFiberState: FiberState = 2

type ReadIdentity = (ctx: Context, agent: Agent) => ToolDefinition | undefined

function original<T extends object>(service: T): T {
  return (service as T & { [symbols.original]?: T })[symbols.original] ?? service
}

/** Resolve the effective read only when its registration is owned by the mounted official tool-fs. */
export async function loadReadIdentity(): Promise<ReadIdentity | undefined> {
  try {
    const [toolFs, { scopeOf, scopeParentOf }] = await Promise.all([import('@deepseek-ai/dsh-tool-fs'), import('@deepseek-ai/dsh-scope')])
    return (ctx, agent) => {
      try {
        const presetScope = scopeOf(ctx)
        const agentScope = scopeOf(agent.ctx)
        if (!presetScope || !agentScope || scopeParentOf(agentScope) !== presetScope) return
        const tools = ctx.get('tools')
        const agentTools = agent.ctx.get('tools')
        if (!tools || !agentTools) return
        const toolService = original(tools)
        if (toolService !== original(agentTools)) return
        const effective = tools.get('read', agentScope)
        const registered = ctx.registry.get(toolFs)
        if (!effective || !registered) return

        for (const fiber of registered.fibers) {
          if (fiber.uid === null || fiber.state !== activeFiberState || (fiber.effectiveConfig as ToolFsConfig | undefined)?.read !== true) continue
          if (fiber.committed?.tools?.value !== toolService) continue
          const providerScope = scopeOf(fiber.ctx)
          // An active tool-fs with read enabled owns the unique read registration in its scope.
          // Compare from that scope so a nearer shadow cannot borrow its identity.
          if ((providerScope === undefined || providerScope === presetScope) && tools.get('read', providerScope) === effective) return effective
        }
      } catch {
        // A missing or ambiguous registry view leaves the read unverified.
      }
    }
  } catch {
    // These host modules are optional outside the managed read path.
  }
}
