/**
 * QQ open-platform bot source plugin.
 *
 * This is the official bot API (q.qq.com), not OneBot: it is a different product
 * with a different identity (OpenID instead of a QQ number), so it registers its
 * own source kind and a deployment may run both adapters at once.
 *
 * Registration is deliberately thin: the plugin hands a factory to `ctx.super110`
 * and asks it to start the configured instance. Every decision — whether a message
 * may wake the model, where a reply goes, who counts as an owner — stays in the
 * core, which is what lets a platform arrive as a package instead of a refactor.
 *
 * @module @super110/adaptor-qqbot
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_BOT_ID, sourceInstances, claimSettingsSection, type SettingsGroupClaim } from '@super110/core'
import type { SourceFactory, SourceInstance } from '@super110/core'
import { QQBOT_KIND } from './normalize.ts'
import { QqbotSource } from './source.ts'
import { Intent } from './wire.ts'

export * from './api.ts'
export * from './gateway.ts'
export * from './normalize.ts'
export * from './source.ts'
export * from './wire.ts'

export const name = 'super110-qqbot'

/** The core owns admission and routing; this plugin only needs it to exist. */
export const inject = ['super110']

/**
 * The intents a deployment gets by default.
 *
 * Group @-messages and single chats are the two things a QQ bot is for; guild
 * channel @-messages are a base permission, so they ride along. Subscribing to an
 * intent the bot may not have makes the gateway close the socket, so a group-only
 * bot should drop `PUBLIC_GUILD_MESSAGES` here rather than wonder why the
 * connection flaps.
 */
export const DEFAULT_INTENTS = Intent.GROUP_AND_C2C_EVENT | Intent.PUBLIC_GUILD_MESSAGES

interface Credentials {
  /** Robot AppID from the developer console. */
  appId: string
  /** Robot AppSecret. Never logged; posted only to the token endpoint. */
  clientSecret: string
  /** Open API root; a sandbox deployment points this at the sandbox host. */
  apiBaseUrl: string
  /** Gateway address, including the protocol. */
  gatewayUrl: string
  /** Intents bitmask: 1<<25 is group + C2C, 1<<30 is guild channel @-messages. */
  intents: number
  /** How long to wait before dialling again after the socket drops. */
  reconnectDelayMs: number
  /** Per-request timeout; the socket itself is not subject to it. */
  requestTimeoutMs: number
  /** Minimum gap between two outbound messages, to stay under the platform's counting. */
  minSendIntervalMs: number
}

const Credentials: Schema<Credentials> = Schema.object({
  appId: Schema.string()
    .description('AppID')
    .comment('QQ 开放平台机器人管理端的 AppID')
    .default(''),
  clientSecret: Schema.string()
    .role('secret')
    .description('AppSecret')
    .comment('只放在配置里；用来换 access_token，不会写进日志或错误')
    .default(''),
  apiBaseUrl: Schema.string()
    .description('API 地址')
    .comment('开放接口根地址；沙箱环境改成沙箱域名')
    .default('https://api.sgroup.qq.com'),
  gatewayUrl: Schema.string()
    .description('网关地址')
    .comment('沙箱用 wss://sandbox.api.sgroup.qq.com/websocket')
    .default('wss://api.sgroup.qq.com/websocket/'),
  intents: Schema.natural()
    .description('intents')
    .comment('位掩码。1<<25 群与单聊，1<<30 频道@；没有频道权限就只留 1<<25')
    .default(DEFAULT_INTENTS),
  reconnectDelayMs: Schema.natural()
    .min(100)
    .description('重连间隔')
    .comment('毫秒，长连接断开后隔多久再连')
    .default(5000),
  requestTimeoutMs: Schema.natural()
    .min(1000)
    .description('请求超时')
    .comment('毫秒，单个 HTTP 调用等多久')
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
  { row: name, title: '凭据', fields: ['appId', 'clientSecret'] },
  { row: name, title: '连接与限流', fields: ['apiBaseUrl', 'gatewayUrl', 'intents', 'reconnectDelayMs', 'requestTimeoutMs', 'minSendIntervalMs'] },
]

export function apply(ctx: Context, config: Config): void {
  // Claimed before anything can return early: an unconfigured row is exactly when
  // somebody needs to open the settings page and paste credentials.
  claimSettingsSection(ctx, {
    id: 'qqbot',
    title: 'QQ 官方',
    // Adapters take 12 and up; this one sits after the ones already published.
    order: 20,
    group: '适配器',
    entries: [name],
    groups: CONFIG_GROUPS,
  })

  const factory: SourceFactory = {
    kind: QQBOT_KIND,
    create: (instance, raw, host) => {
      const options = raw as Credentials
      return new QqbotSource(
        {
          instance,
          appId: options.appId,
          clientSecret: options.clientSecret,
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
    // Both halves are needed before the first dial: without them the token endpoint
    // answers with an error, forever, once every few seconds.
    if (credentials.appId.trim() === '' || credentials.clientSecret.trim() === '') {
      console.warn('[super110/qqbot] appId or clientSecret is empty; no bot will be connected')
      continue
    }
    ctx.effect(() => {
      const service = ctx.super110
      let disposed = false
      void service.startSource(QQBOT_KIND, id, credentials, botId).catch((error: unknown) => {
        if (!disposed) console.error('[super110/qqbot] failed to start:', error)
      })
      return async () => {
        disposed = true
        await service.stopSource(QQBOT_KIND, id)
      }
    })
  }
}
