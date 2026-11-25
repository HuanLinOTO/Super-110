/**
 * Discord source plugin.
 *
 * Registration is deliberately thin: the plugin hands a factory to ctx.super110 and
 * asks it to start the configured instance. Every decision — whether a message may
 * wake the model, where a reply goes — stays in the core, which is what lets a second
 * platform be a package instead of a refactor.
 *
 * @module @super110/adaptor-discord
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_BOT_ID, sourceInstances, claimSettingsSection, type SettingsGroupClaim } from '@super110/core'
import type { SourceFactory, SourceInstance } from '@super110/core'
import { DISCORD_KIND } from './normalize.ts'
import { DiscordSource } from './source.ts'

export * from './api.ts'
export * from './gateway.ts'
export * from './normalize.ts'
export * from './source.ts'
export * from './wire.ts'

export const name = 'super110-discord'

/** The core owns admission and routing; this plugin only needs it to exist. */
export const inject = ['super110']

interface Credentials {
  /** The Bot token from the Discord developer portal. */
  token: string
  /** REST root, version included. */
  apiBaseUrl: string
  /** Gateway wss URL, with the version and the json encoding already on it. */
  gatewayUrl: string
  /** Gateway intents bitmask. The default is guild messages + DMs + message content + guilds. */
  intents: number
  /** How long to wait before dialling again after a drop. */
  reconnectDelayMs: number
  /** How long one REST call may take. */
  requestTimeoutMs: number
  /** Minimum gap between two outbound messages, to stay under rate limits. */
  minSendIntervalMs: number
}

const Credentials: Schema<Credentials> = Schema.object({
  token: Schema.string()
    .role('secret')
    .description('机器人令牌')
    .comment('开发者后台 Bot 页里重生成；它只进请求头')
    .default(''),
  apiBaseUrl: Schema.string()
    .description('REST 地址')
    .comment('一般不用改，改的时候记得带 /api/v10')
    .default('https://discord.com/api/v10'),
  gatewayUrl: Schema.string()
    .description('Gateway 地址')
    .comment('默认 v10 + json 编码；不要加压缩')
    .default('wss://gateway.discord.gg/?v=10&encoding=json'),
  intents: Schema.natural()
    .description('intents')
    .comment('37377 = 服务器消息 + 私聊 + 消息正文 + 服务器信息；正文那位要在后台手动开')
    .default(37_377),
  reconnectDelayMs: Schema.natural()
    .min(100)
    .description('重连间隔')
    .comment('毫秒，掉线后隔多久再连')
    .default(5000),
  requestTimeoutMs: Schema.natural()
    .min(1000)
    .description('请求超时')
    .comment('毫秒，单次 REST 调用等多久')
    .default(15_000),
  minSendIntervalMs: Schema.natural()
    .min(0)
    .description('发送间隔')
    .comment('毫秒，两条消息至少隔这么久，防风控')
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
  { row: name, title: '连接', fields: ['token', 'apiBaseUrl', 'gatewayUrl', 'intents'] },
  { row: name, title: '重连与限流', fields: ['reconnectDelayMs', 'requestTimeoutMs', 'minSendIntervalMs'] },
]

export function apply(ctx: Context, config: Config): void {
  // Claimed before anything can return early: an unconfigured row is exactly when
  // somebody needs to open the settings page and paste a token.
  claimSettingsSection(ctx, {
    id: 'discord',
    title: 'Discord',
    order: 17,
    group: '适配器',
    entries: [name],
    groups: CONFIG_GROUPS,
  })

  const factory: SourceFactory = {
    kind: DISCORD_KIND,
    create: (instance, raw, host) => {
      const options = raw as Credentials
      return new DiscordSource(
        {
          instance,
          token: options.token,
          apiBaseUrl: options.apiBaseUrl,
          gatewayUrl: options.gatewayUrl,
          intents: options.intents,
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
    if (credentials.token.trim() === '') {
      // Loud, but not fatal: a profile may legitimately ship this row disabled and fill
      // the token in later. Nothing is started, so nothing dials.
      console.warn('[super110/discord] token is empty; no bot will be connected')
      continue
    }
    ctx.effect(() => {
      const service = ctx.super110
      let disposed = false
      void service.startSource(DISCORD_KIND, id, credentials, botId).catch((error: unknown) => {
        if (!disposed) console.error('[super110/discord] failed to start:', error)
      })
      return async () => {
        disposed = true
        await service.stopSource(DISCORD_KIND, id)
      }
    })
  }
}
