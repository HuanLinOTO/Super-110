/**
 * The deployment's own model choice, read as agent options.
 *
 * Two callers need the same answer: the resident session, which must be *given*
 * a route rather than left to infer one (a fresh session has no log to remember
 * a selection in, and an agent with neither throws "has no provider/model"), and
 * a dream, which is another fresh session with the same problem.
 *
 * It is read at use time and tolerated as absent: a headless deployment may not
 * mount the default-model row at all.
 *
 * @module @super110/core/agent/default-route
 */

import type { Context } from '@deepseek-ai/cordis'
import type { AgentOptions } from '@deepseek-ai/dsh-agent'

/**
 * Read `ctx.agentDefaultModel` without declaring it required.
 *
 * @param ctx - the plugin context.
 * @returns the selection, or undefined when nobody publishes one.
 */
export function defaultRoute(ctx: Context): AgentOptions | undefined {
  const service = (ctx as unknown as {
    get?: (name: string) => {
      currentSelection?: () => { provider?: unknown; model?: unknown; reasoningEffort?: unknown }
    } | undefined
  }).get?.('agentDefaultModel')
  const current = service?.currentSelection?.()
  if (typeof current?.provider !== 'string' || typeof current.model !== 'string') return undefined
  return {
    provider: current.provider,
    model: current.model,
    // Branded at the seam: the effort id type is nominal, and this value came
    // from the same service that publishes those ids.
    ...(typeof current.reasoningEffort === 'string' ? { reasoningEffort: current.reasoningEffort as never } : {}),
  }
}
