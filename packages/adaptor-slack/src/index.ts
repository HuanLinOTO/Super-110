/**
 * The Slack (Socket Mode) source plugin.
 *
 * Registration is deliberately thin: the plugin hands a factory to
 * `ctx.super110` and asks it to start the configured instance. Every decision —
 * whether a message may wake the model, where a reply goes — stays in the core,
 * which is what lets a second platform be a package instead of a refactor.
 *
 * @module @super110/adaptor-slack
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_BOT_ID, sourceInstances, claimSettingsSection, type SettingsGroupClaim } from '@super110/core'
import type { SourceFactory, SourceInstance } from '@super110/core'
import { SLACK_KIND } from './normalize.ts'
import { SlackSource } from './source.ts'

export * from './api.ts'
export * from './normalize.ts'
export * from './socket.ts'
export * from './source.ts'
export * from './wire.ts'

export const name = 'super110-slack'

/** The core owns admission and routing; this plugin only needs it to exist. */
export const inject = ['super110']

interface Credentials {
  /** xoxb- token, for the Web API. */
  botToken: string
  /** xapp- token, for trading a Socket Mode wss address. */
  appToken: string
  /** Web API root. */
  apiBaseUrl: string
  /** How long to wait before reconnecting after a drop. */
  reconnectDelayMs: number
  /** Timeout for one call. */
  requestTimeoutMs: number
  /** Minimum gap between two outbound messages. */
  minSendIntervalMs: number
}

// Every field carries two strings, and they are not interchangeable: the
// description is its *name* on the settings page, the comment is the one line under
// it. Gluing a parenthetical onto a name (「机器人令牌（xoxb- 开头）」) reads as
// neither. Comments stay short and only say what the name cannot: units, what empty
// means, what changes only take effect later.
const Credentials: Schema<Credentials> = Schema.object({
  botToken: Schema.string()
    .role('secret')
    .description('机器人令牌')
    .comment('xoxb- 开头；发消息、读历史、传文件都用它')
    .default(''),
  appToken: Schema.string()
    .role('secret')
    .description('应用级令牌')
    .comment('xapp- 开头，开 Socket Mode 时生成；只用来换收消息的长连接')
    .default(''),
  apiBaseUrl: Schema.string()
    .description('API 地址')
    .comment('只有走代理或企业网关才需要改')
    .default('https://slack.com/api'),
  reconnectDelayMs: Schema.natural()
    .min(100)
    .description('重连间隔')
    .comment('毫秒；Slack 滚动重启时会主动断你，断了就按这个间隔重连')
    .default(5000),
  requestTimeoutMs: Schema.natural()
    .min(1000)
    .description('请求超时')
    .comment('毫秒，单个 Web API 调用等多久')
    .default(15_000),
  minSendIntervalMs: Schema.natural()
    .min(0)
    .description('发送间隔')
    .comment('毫秒；Slack 按频道限流，大约每秒一条')
    .default(1000),
})

export interface Config extends Credentials {
  instances?: SourceInstance<Credentials>[]
}

export const Config: Schema<Config> = Schema.intersect([
  Credentials,
  Schema.object({ instances: sourceInstances(Credentials).description('连接实例') }),
])

/** How this row's fields are grouped on the settings page. */
export const CONFIG_GROUPS: readonly SettingsGroupClaim[] = [
  { row: name, title: '令牌', fields: ['botToken', 'appToken'] },
  { row: name, title: '连接与限流', fields: ['apiBaseUrl', 'reconnectDelayMs', 'requestTimeoutMs', 'minSendIntervalMs'] },
]

export function apply(ctx: Context, config: Config): void {
  // Claimed before anything can return early: a row with no token is exactly when
  // somebody needs to open the settings page and paste one.
  claimSettingsSection(ctx, {
    id: 'slack',
    title: 'Slack',
    order: 16,
    group: '适配器',
    entries: [name],
    groups: CONFIG_GROUPS,
  })

  const factory: SourceFactory = {
    kind: SLACK_KIND,
    create: (instance, raw, host) => {
      const options = raw as Credentials
      return new SlackSource(
        {
          instance,
          botToken: options.botToken,
          appToken: options.appToken,
          apiBaseUrl: options.apiBaseUrl,
          reconnectDelayMs: options.reconnectDelayMs,
          requestTimeoutMs: options.requestTimeoutMs,
          minSendIntervalMs: options.minSendIntervalMs,
        },
        host,
      )
    },
  }

  // Registered as an effect, not as a bare call: the registry refuses a second
  // registration of the same kind, so a hot reload that left the old factory
  // behind would make the reloaded plugin throw on its first line and die —
  // with the dead kind still listed as if something were serving it.
  ctx.effect(() => ctx.super110.registerSource(factory))

  const instances = config.instances?.length ? config.instances : [
    { id: DEFAULT_BOT_ID, botId: DEFAULT_BOT_ID, credentials: config },
  ]
  for (const { id, botId, credentials } of instances) {
    if (credentials.botToken.trim() === '' || credentials.appToken.trim() === '') {
      // Loud, but not fatal: a profile may legitimately ship this row disabled and
      // fill the tokens in later. Nothing is started, so nothing enters a reconnect loop.
      console.warn('[super110/slack] botToken or appToken is empty; no Slack connection will be made')
      continue
    }
    ctx.effect(() => {
      const service = ctx.super110
      let disposed = false
      void service.startSource(SLACK_KIND, id, credentials, botId).catch((error: unknown) => {
        if (!disposed) console.error('[super110/slack] failed to start:', error)
      })
      return async () => {
        disposed = true
        await service.stopSource(SLACK_KIND, id)
      }
    })
  }
}
