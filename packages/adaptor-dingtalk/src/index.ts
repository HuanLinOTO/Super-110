/**
 * DingTalk Stream-mode source plugin.
 *
 * Registration is deliberately thin: the plugin hands a factory to
 * `ctx.super110` and asks it to start the configured instance. Every decision —
 * whether a message may wake the model, where a reply goes, who counts as an
 * owner — stays in the core, which is what lets a platform arrive as a package
 * instead of a refactor.
 *
 * @module @super110/adaptor-dingtalk
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_BOT_ID, sourceInstances, claimSettingsSection, type SettingsGroupClaim } from '@super110/core'
import type { SourceFactory, SourceInstance } from '@super110/core'
import { DINGTALK_KIND } from './normalize.ts'
import { DingtalkSource } from './source.ts'

export * from './api.ts'
export * from './normalize.ts'
export * from './source.ts'
export * from './stream.ts'
export * from './wire.ts'

export const name = 'super110-dingtalk'

/** The core owns admission and routing; this plugin only needs it to exist. */
export const inject = ['super110']

interface Credentials {
  /** Application Client ID (the field used to be called AppKey). */
  clientId: string
  /** Application Client Secret (used to be called AppSecret). */
  clientSecret: string
  /** The robot's own code, which the send APIs address. */
  robotCode: string
  /** Open API origin; a proxy or a regional gateway is a deployment choice. */
  apiBaseUrl: string
  /** How long to wait before dialing again after the socket drops. */
  reconnectDelayMs: number
  /** Per-request timeout; the socket itself is not subject to it. */
  requestTimeoutMs: number
  /** Minimum gap between two outbound messages, to stay under the platform's counting. */
  minSendIntervalMs: number
}

const Credentials: Schema<Credentials> = Schema.object({
  clientId: Schema.string()
    .description('Client ID')
    .comment('钉钉开放平台应用凭证；企业自建应用里旧称 AppKey')
    .default(''),
  clientSecret: Schema.string()
    .role('secret')
    .description('Client Secret')
    .comment('旧称 AppSecret；只放在配置里，不会写进日志或错误')
    .default(''),
  robotCode: Schema.string()
    .description('机器人编码')
    .comment('机器人设置页里的 ding 开头那串；不是应用的 Client ID')
    .default(''),
  apiBaseUrl: Schema.string()
    .description('API 地址')
    .comment('只有走代理或区域网关才需要改')
    .default('https://api.dingtalk.com'),
  reconnectDelayMs: Schema.natural()
    .min(100)
    .description('重试间隔')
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
  { row: name, title: '凭据', fields: ['clientId', 'clientSecret', 'robotCode'] },
  { row: name, title: '连接与限流', fields: ['apiBaseUrl', 'reconnectDelayMs', 'requestTimeoutMs', 'minSendIntervalMs'] },
]

export function apply(ctx: Context, config: Config): void {
  // Claimed before anything can return early: an unconfigured row is exactly when
  // somebody needs to open the settings page and paste credentials.
  claimSettingsSection(ctx, {
    id: 'dingtalk',
    title: '钉钉',
    order: 14,
    group: '适配器',
    entries: [name],
    groups: CONFIG_GROUPS,
  })

  const factory: SourceFactory = {
    kind: DINGTALK_KIND,
    create: (instance, raw, host) => {
      const options = raw as Credentials
      return new DingtalkSource(
        {
          instance,
          clientId: options.clientId,
          clientSecret: options.clientSecret,
          robotCode: options.robotCode,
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
    // All three are needed before the first dial: the application credentials
    // authenticate the gateway, and the robot code addresses every send. A missing
    // piece is a refused connection retried forever, so nothing is started.
    const missing = credentials.clientId.trim() === '' || credentials.clientSecret.trim() === '' || credentials.robotCode.trim() === ''
    if (missing) {
      console.warn('[super110/dingtalk] clientId / clientSecret / robotCode is empty; no robot will be connected')
      continue
    }
    ctx.effect(() => {
      const service = ctx.super110
      let disposed = false
      void service.startSource(DINGTALK_KIND, id, credentials, botId).catch((error: unknown) => {
        if (!disposed) console.error('[super110/dingtalk] failed to start:', error)
      })
      return async () => {
        disposed = true
        await service.stopSource(DINGTALK_KIND, id)
      }
    })
  }
}
