import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { ConfigEditorService, LlmService, PanelService, WebServerService } from './contract.ts'
import { createPanel, normalizeBase } from './routes.ts'
import { createSectionRegistry } from './settings.ts'

export * from './contract.ts'
export * from './page.ts'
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
  const service = ctx.get('super110') as PanelService | undefined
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
  // Rows this deployment's own patch mounts, grouped once here rather than
  // repeated in every package: a section is a view of the row ids, and these
  // three belong together for whoever runs the bot.
  // Claimed without a disposer on purpose: the registry is this apply's own
  // object, so it dies with the plugin and there is nothing to withdraw from.
  // The model choice is the harness's own row, claimed here so it reads as one
  // setting rather than as a row named after a package.
  registry.register({ id: 'model', title: '模型', order: 5, entries: ['agent-default-model'] })
  // The field blocks of the two bot rows. A row's schema knows which fields
  // exist but not which of them are about the same thing, and twenty-four
  // inputs in one column is not a form, it is a haystack. Listing the names is
  // also the only way to order them by what a person came to change: the two
  // allow lists first, not the watchdog interval.
  registry.register({
    id: 'bot',
    title: '机器人',
    order: 10,
    entries: ['super110-core', 'super110-onebot'],
    groups: [
      { row: 'super110-core', title: '存储', fields: ['stateDir'] },
      { row: 'super110-core', title: '规模', fields: ['maxWorkers', 'maxToolRounds', 'maxOutputTokens'] },
      {
        row: 'super110-core',
        title: '超时与巡检',
        fields: [
          'heartbeatTimeoutMs',
          'workerTurnTimeoutMs',
          'backgroundJobLimitMs',
          'superTurnTimeoutMs',
          'watchdogIntervalMs',
        ],
      },
      { row: 'super110-core', title: '回话', fields: ['replyMaxChars', 'longDocMinChars', 'md2imgMaxMarkdownChars'] },
      { row: 'super110-core', title: '人设', fields: ['persona'] },
      {
        row: 'super110-core',
        title: '谁能用',
        fields: ['allowGroups', 'allowPrivate', 'adminOnlyGroups', 'owners', 'admins', 'permissionPolicy'],
      },
      {
        row: 'super110-core',
        title: '派单',
        fields: ['superAgentPreset', 'workerAgentPreset', 'workerReasoningEffort', 'permissionPreset', 'sendTargets'],
      },
      { row: 'super110-onebot', title: '连接', fields: ['mode', 'endpoint', 'token', 'selfId'] },
      {
        row: 'super110-onebot',
        title: '重连与限流',
        fields: ['reconnectDelayMs', 'requestTimeoutMs', 'minSendIntervalMs'],
      },
      // `reverse` is an object of its own: it already draws with its own name,
      // so giving it a block would print that name twice. It lands in the
      // trailing block instead.
    ],
  })
  registry.register({ id: 'panel', title: '面板', order: 20, entries: ['super110-panel'] })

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
      registry,
      configEditor: hostService<ConfigEditorService>(scope, 'configEditor'),
      llm: hostService<LlmService>(scope, 'llm'),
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