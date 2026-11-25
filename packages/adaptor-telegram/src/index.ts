/**
 * Telegram Bot API source plugin.
 *
 * Registration is deliberately thin: the plugin hands a factory to
 * `ctx.super110` and asks it to start the configured instance. Every decision —
 * whether a message may wake the model, where a reply goes — stays in the core,
 * which is what lets a second platform be a package instead of a refactor.
 *
 * @module @super110/adaptor-telegram
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_BOT_ID, sourceInstances, claimSettingsSection, type SettingsGroupClaim } from '@super110/core'
import type { SourceFactory, SourceInstance } from '@super110/core'
import { TELEGRAM_KIND } from './normalize.ts'
import { TelegramSource } from './source.ts'

export * from './api.ts'
export * from './normalize.ts'
export * from './poller.ts'
export * from './source.ts'
export * from './wire.ts'

export const name = 'super110-telegram'

/** The core owns admission and routing; this plugin only needs it to exist. */
export const inject = ['super110']

interface Credentials {
  /** Bot token from @BotFather. */
  token: string
  /** Bot API origin; a self-hosted server is a deployment choice. */
  apiBaseUrl: string
  /** Seconds the platform may hold one `getUpdates` call open. */
  pollTimeoutSec: number
  /** How long to wait before polling again after a failure. */
  reconnectDelayMs: number
  /** Per-request timeout, excluding the long poll. */
  requestTimeoutMs: number
  /** Minimum gap between two outbound messages, to stay under flood control. */
  minSendIntervalMs: number
}

const Credentials: Schema<Credentials> = Schema.object({
  token: Schema.string()
    .role('secret')
    .description('机器人令牌')
    .comment('找 @BotFather 建一个机器人，把拿到的串贴进来')
    .default(''),
  apiBaseUrl: Schema.string()
    .description('API 地址')
    .comment('只有自建 Bot API 服务端才需要改')
    .default('https://api.telegram.org'),
  pollTimeoutSec: Schema.natural()
    .min(1)
    .max(60)
    .description('长轮询秒数')
    .comment('一次取消息最多挂多久；越大越省请求')
    .default(30),
  reconnectDelayMs: Schema.natural()
    .min(100)
    .description('重试间隔')
    .comment('毫秒，出错后隔多久再取')
    .default(5000),
  requestTimeoutMs: Schema.natural()
    .min(1000)
    .description('请求超时')
    .comment('毫秒，长轮询以外单个调用等多久')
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
  { row: name, title: '连接', fields: ['token', 'apiBaseUrl'] },
  { row: name, title: '轮询与限流', fields: ['pollTimeoutSec', 'reconnectDelayMs', 'requestTimeoutMs', 'minSendIntervalMs'] },
]

export function apply(ctx: Context, config: Config): void {
  // Claimed before anything can return early: an unconfigured row is exactly when
  // somebody needs to open the settings page and paste a token.
  claimSettingsSection(ctx, {
    id: 'telegram',
    title: 'Telegram',
    order: 13,
    group: '适配器',
    entries: [name],
    groups: CONFIG_GROUPS,
  })

  const factory: SourceFactory = {
    kind: TELEGRAM_KIND,
    create: (instance, raw, host) => {
      const options = raw as Credentials
      return new TelegramSource(
        {
          instance,
          token: options.token,
          apiBaseUrl: options.apiBaseUrl,
          pollTimeoutSec: options.pollTimeoutSec,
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
      // Loud, but not fatal: a profile may legitimately ship this row disabled and
      // fill the token in later. Nothing is started, so nothing polls.
      console.warn('[super110/telegram] token is empty; no bot will be polled')
      continue
    }
    ctx.effect(() => {
      const service = ctx.super110
      let disposed = false
      void service.startSource(TELEGRAM_KIND, id, credentials, botId).catch((error: unknown) => {
        if (!disposed) console.error('[super110/telegram] failed to start:', error)
      })
      return async () => {
        disposed = true
        await service.stopSource(TELEGRAM_KIND, id)
      }
    })
  }
}
