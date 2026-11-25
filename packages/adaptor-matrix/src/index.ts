/**
 * Matrix (Client-Server API) source plugin.
 *
 * Registration is deliberately thin: the plugin hands a factory to
 * `ctx.super110` and asks it to start the configured instance. Every decision —
 * whether a message may wake the model, where a reply goes — stays in the core,
 * which is what lets a second platform be a package instead of a refactor.
 *
 * @module @super110/adaptor-matrix
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { DEFAULT_BOT_ID, sourceInstances, claimSettingsSection, type SettingsGroupClaim } from '@super110/core'
import type { SourceFactory, SourceInstance } from '@super110/core'
import { MATRIX_KIND } from './normalize.ts'
import { MatrixSource } from './source.ts'

export * from './api.ts'
export * from './normalize.ts'
export * from './poller.ts'
export * from './source.ts'
export * from './wire.ts'

export const name = 'super110-matrix'

/** The core owns admission and routing; this plugin only needs it to exist. */
export const inject = ['super110']

interface Credentials {
  /** Client-Server API base, e.g. `https://matrix.example.org`. */
  homeserverUrl: string
  /** Long-lived access token. Preferred: it does not need the account password. */
  accessToken: string
  /** Account to log in as, when no access token is configured. */
  userId: string
  password: string
  /** Milliseconds the homeserver may hold one `/sync` open. */
  pollTimeoutMs: number
  /** How long to wait before syncing again after a failure. */
  reconnectDelayMs: number
  /** Per-request timeout, excluding the long poll. */
  requestTimeoutMs: number
  /** Minimum gap between two outbound messages, to stay under rate limits. */
  minSendIntervalMs: number
}

const Credentials: Schema<Credentials> = Schema.object({
  homeserverUrl: Schema.string()
    .description('服务器地址')
    .comment('Client-Server API 根地址，例如 https://matrix.org')
    .default(''),
  accessToken: Schema.string()
    .role('secret')
    .description('访问令牌')
    .comment('推荐填这个；留空则用下面的账号密码登录')
    .default(''),
  userId: Schema.string()
    .description('账号')
    .comment('完整 id（@bot:server）或本地部分；用令牌时留空')
    .default(''),
  password: Schema.string()
    .role('secret')
    .description('密码')
    .comment('只在没填访问令牌时用；登录后设备名为 Super-110')
    .default(''),
  pollTimeoutMs: Schema.natural()
    .min(0)
    .max(30_000)
    .description('长轮询毫秒')
    .comment('一次 /sync 最多挂多久；协议上限 30 秒')
    .default(20_000),
  reconnectDelayMs: Schema.natural()
    .min(100)
    .description('重试间隔')
    .comment('毫秒，出错后隔多久再同步')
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
    .default(500),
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
  { row: name, title: '连接', fields: ['homeserverUrl', 'accessToken', 'userId', 'password'] },
  { row: name, title: '轮询与限流', fields: ['pollTimeoutMs', 'reconnectDelayMs', 'requestTimeoutMs', 'minSendIntervalMs'] },
]

export function apply(ctx: Context, config: Config): void {
  // Claimed before anything can return early: an unconfigured row is exactly when
  // somebody needs to open the settings page and paste a token.
  claimSettingsSection(ctx, {
    id: 'matrix',
    title: 'Matrix',
    // Adapters after the core's own sections; the panel reads these in ascending
    // order and ties keep registration order.
    order: 15,
    group: '适配器',
    entries: [name],
    groups: CONFIG_GROUPS,
  })

  const factory: SourceFactory = {
    kind: MATRIX_KIND,
    create: (instance, raw, host) => {
      const options = raw as Credentials
      return new MatrixSource(
        {
          instance,
          homeserverUrl: options.homeserverUrl,
          accessToken: options.accessToken,
          userId: options.userId,
          password: options.password,
          pollTimeoutMs: options.pollTimeoutMs,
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
    if (credentials.homeserverUrl.trim() === '') {
      // Loud, but not fatal: a profile may legitimately ship this row disabled and
      // fill the address in later. Nothing is started, so nothing syncs.
      console.warn('[super110/matrix] homeserverUrl is empty; no account will be synced')
      continue
    }
    if (credentials.accessToken.trim() === '' && (credentials.userId.trim() === '' || credentials.password === '')) {
      console.warn('[super110/matrix] neither an access token nor a user id + password is configured; no account will be synced')
      continue
    }
    ctx.effect(() => {
      const service = ctx.super110
      let disposed = false
      void service.startSource(MATRIX_KIND, id, credentials, botId).catch((error: unknown) => {
        if (!disposed) console.error('[super110/matrix] failed to start:', error)
      })
      return async () => {
        disposed = true
        await service.stopSource(MATRIX_KIND, id)
      }
    })
  }
}
