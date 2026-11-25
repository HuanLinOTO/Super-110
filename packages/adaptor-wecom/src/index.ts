/**
 * WeCom smart-bot source plugin.
 *
 * Registration is deliberately thin: the plugin hands a factory to
 * `ctx.super110` and asks it to start the configured instance. Every decision —
 * whether a message may wake the model, where a reply goes, who counts as an
 * owner — stays in the core, which is what lets a platform arrive as a package
 * instead of a refactor.
 *
 * @module @super110/adaptor-wecom
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_BOT_ID, sourceInstances, claimSettingsSection, type SettingsGroupClaim } from '@super110/core'
import type { SourceFactory, SourceInstance } from '@super110/core'
import { WECOM_KIND } from './normalize.ts'
import { WecomSource } from './source.ts'

export * from './normalize.ts'
export * from './socket.ts'
export * from './source.ts'
export * from './wire.ts'

export const name = 'super110-wecom'

/** The core owns admission and routing; this plugin only needs it to exist. */
export const inject = ['super110']

interface Credentials {
  /** The smart bot's id, as the admin console assigns it. */
  botId: string
  /** The long-connection secret that pairs with that id. */
  botSecret: string
  /**
   * The bot's display name in a chat.
   *
   * A group message carries no mention list — the @ is literal text — so this is
   * the only thing that can tell being addressed from being named.
   */
  botName: string
  /** Socket address; a proxy or a regional gateway is a deployment choice. */
  wsEndpoint: string
  /** How long to wait before dialing again after the socket drops. */
  reconnectDelayMs: number
  /** Heartbeat period; an idle connection hibernates without one. */
  pingIntervalMs: number
  /** How long to wait for the platform's ack of one frame. */
  ackTimeoutMs: number
  /** Minimum gap between two outbound messages, to stay under the platform's counting. */
  minSendIntervalMs: number
}

const Credentials: Schema<Credentials> = Schema.object({
  botId: Schema.string()
    .description('机器人 ID')
    .comment('管理后台创建智能机器人时分配的 botid')
    .default(''),
  botSecret: Schema.string()
    .role('secret')
    .description('机器人 Secret')
    .comment('长连接专用密钥；只放在配置里，不会写进日志或错误')
    .default(''),
  botName: Schema.string()
    .description('机器人显示名')
    .comment('群里被 @ 的名字；留空则群消息永远不算叫它')
    .default(''),
  wsEndpoint: Schema.string()
    .description('长连接地址')
    .comment('只有走代理或区域网关才需要改')
    .default('wss://openws.work.weixin.qq.com'),
  reconnectDelayMs: Schema.natural()
    .min(100)
    .description('重试间隔')
    .comment('毫秒，长连接断开后隔多久再连')
    .default(5000),
  pingIntervalMs: Schema.natural()
    .min(1000)
    .description('心跳间隔')
    .comment('毫秒，空闲连接不心跳会被回收')
    .default(30_000),
  ackTimeoutMs: Schema.natural()
    .min(500)
    .description('应答超时')
    .comment('毫秒，一帧发出去等平台确认多久；确认是唯一的送达凭据')
    .default(5000),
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
  { row: name, title: '凭据', fields: ['botId', 'botSecret', 'botName'] },
  { row: name, title: '连接与心跳', fields: ['wsEndpoint', 'reconnectDelayMs', 'pingIntervalMs', 'ackTimeoutMs'] },
  { row: name, title: '发送', fields: ['minSendIntervalMs'] },
]

export function apply(ctx: Context, config: Config): void {
  // Claimed before anything can return early: an unconfigured row is exactly when
  // somebody needs to open the settings page and paste credentials.
  claimSettingsSection(ctx, {
    id: 'wecom',
    title: '企业微信',
    order: 19,
    group: '适配器',
    entries: [name],
    groups: CONFIG_GROUPS,
  })

  const factory: SourceFactory = {
    kind: WECOM_KIND,
    create: (instance, raw, host) => {
      const options = raw as Credentials
      return new WecomSource(
        {
          instance,
          botId: options.botId,
          botSecret: options.botSecret,
          botName: options.botName,
          wsEndpoint: options.wsEndpoint,
          reconnectDelayMs: options.reconnectDelayMs,
          pingIntervalMs: options.pingIntervalMs,
          ackTimeoutMs: options.ackTimeoutMs,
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
    // Both are needed by the subscribe frame; with either missing the connection
    // would be refused and retried forever. Nothing is started.
    if (credentials.botId.trim() === '' || credentials.botSecret.trim() === '') {
      console.warn('[super110/wecom] botId or botSecret is empty; no long connection will be opened')
      continue
    }
    ctx.effect(() => {
      const service = ctx.super110
      let disposed = false
      void service.startSource(WECOM_KIND, id, credentials, botId).catch((error: unknown) => {
        if (!disposed) console.error('[super110/wecom] failed to start:', error)
      })
      return async () => {
        disposed = true
        await service.stopSource(WECOM_KIND, id)
      }
    })
  }
}
