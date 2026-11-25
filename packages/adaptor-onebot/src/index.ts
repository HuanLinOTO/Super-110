/**
 * OneBot v11 source plugin.
 *
 * Registration is deliberately thin: the plugin hands a factory to
 * `ctx.super110` and asks it to start the configured instance. All the decisions
 * — whether a message may wake the model, where a reply goes — stay in the core,
 * so a second platform arrives as another package with the same shape.
 *
 * @module @super110/adaptor-onebot
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_BOT_ID, sourceInstances, claimSettingsSection, type SettingsGroupClaim } from '@super110/core'
import type { SourceFactory, SourceInstance } from '@super110/core'
import { SKILLS_DIR, onebotSkillProvider } from './skills.ts'
import { OneBotSource } from './source.ts'
import { groupFilesTool, onebotTool } from './tools.ts'

export * from './actions.ts'
export * from './client.ts'
export * from './cq.ts'
export * from './normalize.ts'
export * from './reverse.ts'
export * from './skills.ts'
export * from './source.ts'
export * from './tools.ts'

export const name = 'super110-onebot'

/**
 * The core owns admission and routing; this plugin only needs it to exist.
 *
 * `tools` is here for the other half of an adapter: a platform has capabilities
 * the core contract has no word for, and those are registered straight onto the
 * dsh registry. Global on purpose — a worker asking what a group keeps must see
 * the same tool the router does.
 */
export const inject = ['super110', 'tools']

interface Credentials {
  /**
   * Which side dials. `forward` connects out to {@link Config.endpoint}; `reverse`
   * listens on {@link Config.reverse} and lets the implementation connect in.
   */
  mode: 'forward' | 'reverse'
  /** Forward WebSocket endpoint of the OneBot implementation, e.g. `ws://127.0.0.1:3001`. */
  endpoint: string
  /** Access token the implementation expects, empty when it accepts anonymous clients. */
  token: string
  /** The bot's own QQ number; used to recognize `at` and to drop self-traffic. */
  selfId: string
  /** How long to wait before redialling after a drop. */
  reconnectDelayMs: number
  /** Per-action response timeout. */
  requestTimeoutMs: number
  /** Minimum gap between two outbound messages, to stay under flood control. */
  minSendIntervalMs: number
  /** Reverse mode: where the implementation dials in. Port 0 asks for a free one. */
  reverse: {
    host: string
    port: number
    path: string
  }
  /**
   * Actions the gateway tool refuses.
   *
   * The gateway is the account's whole permission set, so the handful of
   * actions with no way back — the bot leaving, restarting, dropping its cache,
   * deleting a friend — are refused by name rather than left to judgement.
   * Everything else is allowed: it is read-only, reversible, or visible enough
   * that its own result explains it.
   */
  deniedActions: string[]
}

const credentialFields = {
  mode: Schema.union(['forward', 'reverse'])
    .description('连接方向')
    .comment('forward 主动连端点；reverse 等实现连进来')
    .default('forward'),
  endpoint: Schema.string()
    .description('端点')
    .comment('实现端的正向 WebSocket 地址')
    .default(''),
  token: Schema.string()
    .role('secret')
    .description('访问令牌')
    .comment('实现端没设令牌就留空')
    .default(''),
  selfId: Schema.string()
    .description('机器人 QQ')
    .comment('自己的号，用来认出 at 和挡掉自发消息')
    .default(''),
  reconnectDelayMs: Schema.natural()
    .min(100)
    .description('重连间隔')
    .comment('毫秒')
    .default(5000),
  requestTimeoutMs: Schema.natural()
    .min(1000)
    .description('请求超时')
    .comment('毫秒，单个 API 调用等多久')
    .default(15_000),
  minSendIntervalMs: Schema.natural()
    .min(0)
    .description('发送间隔')
    .comment('毫秒，两条消息至少隔这么久，防风控')
    .default(800),
  reverse: Schema.object({
    host: Schema.string().description('监听地址').default('127.0.0.1'),
    port: Schema.natural()
      .max(65_535)
      .description('监听端口')
      .comment('0 表示让系统挑一个空闲的')
      .default(3002),
    path: Schema.string().description('监听路径').default('/onebot'),
  })
    .description('反向监听')
    .comment('只在连接方向为 reverse 时使用')
    .default({ host: '127.0.0.1', port: 3002, path: '/onebot' }),
  deniedActions: Schema.array(Schema.string())
    .description('拒绝的动作')
    .comment('这些写给模型的工具不给调：做了就没法从外面撤销')
    .default(['bot_exit', 'set_restart', 'clean_cache', 'delete_friend', 'set_group_leave']),
}

const Credentials: Schema<Credentials> = Schema.object(credentialFields)

export interface Config extends Credentials {
  instances?: SourceInstance<Credentials>[]
}

export const Config: Schema<Config> = Schema.object({
  ...credentialFields,
  instances: sourceInstances(Credentials).description('连接实例'),
})

/**
 * How this row's fields are grouped on the settings page.
 *
 * `reverse` is left out on purpose: it is an object with its own name, so it
 * draws as a named block already and giving it a block would print that name
 * twice. It lands in the trailing block instead.
 */
export const CONFIG_GROUPS: readonly SettingsGroupClaim[] = [
  { row: name, title: '连接', fields: ['mode', 'endpoint', 'token', 'selfId', 'instances'] },
  { row: name, title: '重连与限流', fields: ['reconnectDelayMs', 'requestTimeoutMs', 'minSendIntervalMs'] },
  { row: name, title: '权限', fields: ['deniedActions'] },
]

export function apply(ctx: Context, config: Config): void {
  // Claimed before anything can return early: an unconfigured row is exactly
  // when somebody needs to open the settings page and fill it in.
  claimSettingsSection(ctx, {
    id: 'onebot',
    title: 'OneBot',
    order: 12,
    // An adapter is not one of this deployment's own settings: it is a thing
    // that can be unplugged, reconfigured and run twice, so it gets its own
    // rail block instead of a row between 核心 and 面板.
    group: '适配器',
    entries: [name],
    groups: CONFIG_GROUPS,
  })

  // The NapCat reference ships with this package, so it is registered before
  // the connection guard below: what it explains is the platform, not this
  // deployment's socket. Optional on purpose — a host without the skills
  // service loses a catalog, not the adapter.
  ctx.inject(['skills'], (scope: Context) => {
    scope.effect(() => scope.skills.registerProvider(() => onebotSkillProvider({ dir: SKILLS_DIR })))
  })

  const policies = new WeakMap<OneBotSource, readonly string[]>()

  const factory: SourceFactory = {
    kind: 'onebot',
    create: (instance, raw, host) => {
      const options = raw as Credentials
      const source = new OneBotSource(
        {
          instance,
          endpoint: options.endpoint,
          token: options.token,
          selfId: options.selfId,
          reconnectDelayMs: options.reconnectDelayMs,
          requestTimeoutMs: options.requestTimeoutMs,
          minSendIntervalMs: options.minSendIntervalMs,
          mode: options.mode,
          reverse: options.reverse,
        },
        host,
      )
      policies.set(source, options.deniedActions)
      return source
    },
  }

  // Registered as an effect, not as a bare call: the registry refuses a second
  // registration of the same kind, so a hot reload that left the old factory
  // behind would make the reloaded plugin throw on its first line and die —
  // with the dead kind still listed as if something were serving it.
  ctx.effect(() => ctx.super110.registerSource(factory))

  // Global registration, not a per-session install: the registry gives every
  // agent the same view, so the router and each worker get this without either
  // knowing that OneBot exists. Per-session installs reached the router only.
  const core = ctx.super110
  const source = (sessionId: string): OneBotSource | undefined =>
    core.sourceForSession(sessionId, 'onebot') as OneBotSource | undefined
  ctx.effect(() => ctx.tools.register(groupFilesTool({ source })))
  ctx.effect(() => ctx.tools.register(onebotTool({
    source,
    denied: (source) => policies.get(source) ?? [],
  })))

  const instances = config.instances?.length ? config.instances : [
    { id: DEFAULT_BOT_ID, botId: DEFAULT_BOT_ID, credentials: config },
  ]
  for (const { id, botId, credentials } of instances) {
    if (credentials.selfId === '' || (credentials.mode !== 'reverse' && credentials.endpoint === '')) {
      console.warn('[super110/onebot] endpoint or selfId is empty; no connection will be made')
      continue
    }
    ctx.effect(() => {
      let disposed = false
      void core.startSource('onebot', id, credentials, botId).catch((error: unknown) => {
        if (!disposed) console.error('[super110/onebot] failed to start:', error)
      })
      return async () => {
        disposed = true
        await core.stopSource('onebot', id)
      }
    })
  }
}
