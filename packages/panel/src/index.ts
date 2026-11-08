/**
 * The IM-specific panel: what a person must handle, for conversation channels.
 *
 * Three blocks, and only three, because everything else is already a harness
 * panel: which tickets are waiting on a person (`roster`, `jobs` and the
 * unanswered-question inbox live in the shell), which groups may wake the bot,
 * and what an outbound message would look like before it is sent. Redrawing a
 * panel the shell already has is how two views of the same fact start to
 * disagree.
 *
 * The route is a plain HTTP prefix with a self-contained page rather than a
 * browser half-package: `tsc -b` emits no client bundle, and a page that needs
 * no build step cannot drift out of sync with one.
 *
 * @module @super110/panel
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { PanelService, WebServerService } from './contract.ts'
import { createPanel, normalizeBase } from './routes.ts'

export * from './contract.ts'
export * from './page.ts'
export * from './routes.ts'
export * from './validate.ts'
export * from './views.ts'

export const name = 'super110-panel'

/** The panel reads the orchestration service and nothing else. */
export const inject = ['super110']

export interface Config {
  /** URL prefix the panel is served under. */
  path: string
  /** How often an open event stream re-reads the board. */
  sseIntervalMs: number
  /** Finished tickets still shown, newest first. */
  endedLimit: number
}

export const Config: Schema<Config> = Schema.object({
  path: Schema.string().default('/super110'),
  sseIntervalMs: Schema.natural().min(250).default(2000),
  endedLimit: Schema.natural().max(500).default(20),
})

export function apply(ctx: Context, config: Config): void {
  // Read, not `ctx.super110`: the service is typed structurally (src/contract.ts),
  // so this package compiles without `@super110/core`'s type surface and cannot
  // break when that package's declarations move.
  const service = ctx.get('super110') as PanelService | undefined
  if (service === undefined) {
    console.warn('[super110/panel] ctx.super110 is missing; the panel stays unmounted')
    return
  }

  const base = normalizeBase(config.path)

  // `webServer` is deliberately not in the plugin's own `inject`: a headless
  // deployment has no web server, and demanding one would cost the bot its
  // activation to gain a page nobody can open. This inner injection runs when —
  // and only while — the host actually provides one.
  ctx.inject(['webServer'], (scope: Context) => {
    const server = scope.get('webServer') as WebServerService | undefined
    if (server === undefined) return
    const panel = createPanel({
      service,
      base,
      endedLimit: config.endedLimit,
      sseIntervalMs: config.sseIntervalMs,
    })
    scope.effect(() => {
      const unmount = server.register({ kind: 'prefix', path: base, handler: panel.handler })
      console.log('[super110/panel] panel mounted at ' + base)
      return () => {
        unmount()
        panel.close()
      }
    }, 'super110-panel: route')
  })
}
