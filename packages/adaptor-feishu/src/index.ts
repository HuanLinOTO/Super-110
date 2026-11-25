/**
 * Feishu / Lark open-platform source plugin.
 *
 * Registration is deliberately thin: the plugin hands a factory to
 * `ctx.super110` and asks it to start the configured instance. Every decision —
 * whether a message may wake the model, where a reply goes — stays in the core,
 * which is what lets a second platform be a package instead of a refactor.
 *
 * @module @super110/adaptor-feishu
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_BOT_ID, sourceInstances, claimSettingsSection, type SettingsGroupClaim } from '@super110/core'
import type { SourceFactory, SourceInstance } from '@super110/core'
import { FEISHU_KIND } from './normalize.ts'
import { FeishuSource } from './source.ts'

export * from './api.ts'
export * from './callback.ts'
export * from './normalize.ts'
export * from './source.ts'
export * from './wire.ts'

export const name = 'super110-feishu'

/** The core owns admission and routing; this plugin only needs it to exist. */
export const inject = ['super110']

interface Credentials {
  /**
   * Which end receives events.
   *
   * `websocket` opens a long connection the platform authenticates, so nothing
   * has to reach this machine from the internet. `callback` is the older HTTP
   * route and needs a public address in front of it.
   */
  mode: 'websocket' | 'callback'
  /** App id from the open platform console. */
  appId: string
  /** App secret. Spent once per tenant token, never logged. */
  appSecret: string
  /** `https://open.feishu.cn` for Feishu, `https://open.larksuite.com` for Lark. */
  apiBaseUrl: string
  /** Address the callback endpoint binds to. */
  listenHost: string
  /** Port the callback endpoint binds to; something public has to forward to it. */
  listenPort: number
  /** Path the console's event subscription points at. */
  callbackPath: string
  /** The console's verification token; empty accepts a push from any sender. */
  verificationToken: string
  /** The console's Encrypt Key; empty means pushes arrive in clear text. */
  encryptKey: string
  /** Per-request timeout for open-platform calls. */
  requestTimeoutMs: number
  /** Minimum gap between two outbound messages; 0 means no artificial gap. */
  minSendIntervalMs: number
}

const Credentials: Schema<Credentials> = Schema.object({
  mode: Schema.union(['websocket', 'callback'])
    .description('接入方式')
    .comment('websocket 长连接不用公网，本机就能收；callback 要一个公网地址打进来')
    .default('websocket'),
  appId: Schema.string()
    .description('App ID')
    .comment('开放平台 → 凭证与基础信息里的 App ID')
    .default(''),
  appSecret: Schema.string()
    .role('secret')
    .description('App Secret')
    .comment('同一页面的 App Secret；只用来换 tenant token，不会写进日志')
    .default(''),
  apiBaseUrl: Schema.string()
    .description('开放平台地址')
    .comment('飞书填 open.feishu.cn，Lark 国际版填 open.larksuite.com')
    .default('https://open.feishu.cn'),
  listenHost: Schema.string()
    .description('回调监听地址')
    .comment('只在 callback 模式用；本机反代后面就保持 127.0.0.1')
    .default('127.0.0.1'),
  listenPort: Schema.natural()
    .min(1)
    .max(65_535)
    .description('回调端口')
    .comment('只在 callback 模式用；事件订阅要能从这里打进来')
    .default(8787),
  callbackPath: Schema.string()
    .description('回调路径')
    .comment('只在 callback 模式用；开放平台事件订阅里那个公网地址的路径部分')
    .default('/feishu/events'),
  verificationToken: Schema.string()
    .role('secret')
    .description('Verification Token')
    .comment('只在 callback 模式用；留空则不校验来者，公网暴露时务必填')
    .default(''),
  encryptKey: Schema.string()
    .role('secret')
    .description('Encrypt Key')
    .comment('只在 callback 模式用；填了才解得开加密推送。长连接不需要它')
    .default(''),
  requestTimeoutMs: Schema.natural()
    .min(1000)
    .description('请求超时')
    .comment('毫秒，调开放平台单个接口等多久')
    .default(15_000),
  minSendIntervalMs: Schema.natural()
    .min(0)
    .description('发送间隔')
    .comment('毫秒，两条消息至少隔这么久；0 表示不额外等，被限流再调大')
    .default(0),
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
  { row: name, title: '凭据', fields: ['mode', 'appId', 'appSecret', 'apiBaseUrl'] },
  // Named for when they apply, because five fields that do nothing in the
  // default mode are exactly the kind of thing an operator fills in and then
  // wonders why nothing changed.
  {
    row: name,
    title: '回调（仅 callback 模式）',
    fields: ['listenHost', 'listenPort', 'callbackPath', 'verificationToken', 'encryptKey'],
  },
  { row: name, title: '发送', fields: ['requestTimeoutMs', 'minSendIntervalMs'] },
]

export function apply(ctx: Context, config: Config): void {
  // Claimed before anything can return early: an unconfigured row is exactly
  // when somebody needs to open the settings page and paste the credentials.
  claimSettingsSection(ctx, {
    id: 'feishu',
    title: '飞书',
    order: 18,
    group: '适配器',
    entries: [name],
    groups: CONFIG_GROUPS,
  })

  const factory: SourceFactory = {
    kind: FEISHU_KIND,
    create: (instance, raw, host) => {
      const options = raw as Credentials
      return new FeishuSource(
        {
          instance,
          mode: options.mode,
          appId: options.appId,
          appSecret: options.appSecret,
          apiBaseUrl: options.apiBaseUrl,
          listenHost: options.listenHost,
          listenPort: options.listenPort,
          callbackPath: options.callbackPath,
          verificationToken: options.verificationToken,
          encryptKey: options.encryptKey,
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
    if (credentials.appId.trim() === '' || credentials.appSecret.trim() === '') {
      // Loud, but not fatal: a profile may legitimately ship this row disabled and
      // fill the credentials in later. Nothing is started, so no port is held.
      console.warn('[super110/feishu] appId or appSecret is empty; no event callback will be opened')
      continue
    }
    ctx.effect(() => {
      const service = ctx.super110
      let disposed = false
      void service.startSource(FEISHU_KIND, id, credentials, botId).catch((error: unknown) => {
        if (!disposed) console.error('[super110/feishu] failed to start:', error)
      })
      return async () => {
        disposed = true
        await service.stopSource(FEISHU_KIND, id)
      }
    })
  }
}
