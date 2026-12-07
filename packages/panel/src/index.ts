import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type {
  AgentPresetService,
  ConfigEditorService,
  LlmService,
  PanelBotRegistry,
  PanelService,
  PermissionPresetService,
  WebServerService,
} from './contract.ts'
import { createBotPanel, createPanel, normalizeBase } from './routes.ts'
import { createSectionRegistry } from './settings.ts'

export * from './contract.ts'
export * from './routes.ts'
export * from './settings.ts'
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
  path: Schema.string()
    .description('挂载路径')
    .comment('面板与它的接口都在这个前缀下，改了要重启才生效')
    .default('/super110'),
  sseIntervalMs: Schema.natural()
    .min(250)
    .description('看板刷新间隔')
    .comment('毫秒。画面开着时多久重新读一次票据')
    .default(2000),
  endedLimit: Schema.natural()
    .max(500)
    .description('已结束票据保留数')
    .comment('最新的排前面，超出的不再显示')
    .default(20),
})

/**
 * Read one host service without declaring it in `inject`.
 *
 * A headless deployment has no `configEditor` and no `llm`, and demanding either
 * would cost the bot its activation to gain a form nobody can open. The same
 * structural read the panel already uses for `ctx.super110`.
 *
 * @param ctx - the plugin context.
 * @param service - host service name.
 * @returns the service, or undefined when this profile has none.
 */
function hostService<T>(ctx: Context, service: string): T | undefined {
  const getter = (ctx as unknown as { get?: (name: string, strict?: boolean) => unknown }).get
  // strict=false: absence is a deployment shape, not an error.
  return typeof getter === 'function' ? getter.call(ctx, service, false) as T | undefined : undefined
}

export function apply(ctx: Context, config: Config): void {
  // Read, not `ctx.super110`: the service is typed structurally (src/contract.ts),
  // so this package compiles without `@super110/core`'s type surface and cannot
  // break when that package's declarations move.
  const service = ctx.get('super110') as (PanelService & { bots?: PanelBotRegistry; legacyState?: boolean }) | undefined
  if (service === undefined) {
    console.warn('[super110/panel] ctx.super110 is missing; the panel stays unmounted')
    return
  }

  const base = normalizeBase(config.path)

  // The sections the settings page shows. The registry is this package's own:
  // every other plugin claims its section through `ctx.super110Settings` while
  // it is loaded, so a section appears exactly as long as its rows do.
  const registry = createSectionRegistry()
  ctx.provide('super110Settings', {
    register: (section: Parameters<typeof registry.register>[0]) => registry.register(section),
    list: () => registry.list(),
  })
  // Only the two rows this package is responsible for. Every other package
  // claims its own section through `claimSettingsSection` (@super110/core), so
  // adding a plugin never means editing this file: a rail entry is a view of
  // one package's row, not a bucket the deployment keeps by hand.
  //
  // Claimed without a disposer on purpose: the registry is this apply's own
  // object, so it dies with the plugin and there is nothing to withdraw from.
  // The model choice is the harness's own row, claimed here so it reads as one
  // setting rather than as a row named after a package.
  registry.register({ id: 'model', title: '模型', order: 5, entries: ['agent-default-model'] })
  registry.register({ id: 'panel', title: '面板', order: 20, entries: ['super110-panel'] })

  // `webServer` is deliberately not in the plugin's own `inject`: a headless
  // deployment has no web server, and demanding one would cost the bot its
  // activation to gain a page nobody can open. This inner injection runs when —
  // and only while — the host actually provides one.
  ctx.inject(['webServer'], (scope: Context) => {
    const server = scope.get('webServer') as WebServerService | undefined
    if (server === undefined) return
    const options = {
      base,
      endedLimit: config.endedLimit,
      sseIntervalMs: config.sseIntervalMs,
      registry,
      configEditor: hostService<ConfigEditorService>(scope, 'configEditor'),
      llm: hostService<LlmService>(scope, 'llm'),
      agentPresets: hostService<AgentPresetService>(scope, 'agentPresets'),
      permissionPresets: hostService<PermissionPresetService>(scope, 'permissionPresets'),
    }
    const panel = service.bots === undefined ? createPanel({ ...options, service }) : createBotPanel(
      options,
      service.bots,
      // Nothing to ask here: the route is registered with the host's default
      // `required` auth, so webServer has already refused every request that
      // carries no Peer before this handler runs. Asking Connection a second
      // time was a second truth over the same question — and since the call it
      // made (`requestRejection`) never existed on the service, every panel
      // route answered 400 with an empty body while the shell next door was
      // logged in. Writes still pass `originAllowed` below, which is this
      // panel's own fence over its own mutations.
      () => undefined,
      () => service.legacyState === true,
    )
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
