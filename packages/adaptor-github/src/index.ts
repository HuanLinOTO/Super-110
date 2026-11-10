/**
 * The GitHub source plugin.
 *
 * Registration is deliberately thin: the plugin hands a factory to
 * `ctx.super110` and asks it to start the configured instance. Every decision —
 * whether a comment may wake the model, where a reply goes — stays in the core,
 * which is what lets another platform be a package instead of a refactor.
 *
 * @module @super110/adaptor-github
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { claimSettingsSection, type SettingsGroupClaim } from '@super110/core'
import type { SourceFactory } from '@super110/core'
import { GITHUB_KIND } from './normalize.ts'
import { GitHubSource } from './source.ts'

export * from './api.ts'
export * from './normalize.ts'
export * from './source.ts'
export * from './wire.ts'

export const name = 'super110-github'

/** The core owns admission and routing; this plugin only needs it to exist. */
export const inject = ['super110']

export interface Config {
  /** A personal access token. Every read and every comment is made as its owner. */
  token: string
  /** API root. */
  apiBaseUrl: string
  /** `owner/repo` allowlist; empty follows every thread GitHub notifies about. */
  repos: string[]
  /** The handle an `@` has to carry; empty means the token owner's own login. */
  mention: string
  /** How often to ask GitHub where there is new activity. */
  pollIntervalMs: number
  /** How long to wait before asking again after a failure GitHub did not explain. */
  reconnectDelayMs: number
  /** Timeout for one call. */
  requestTimeoutMs: number
}

// Every field carries two strings, and they are not interchangeable: the
// description is its *name* on the settings page, the comment is the one line under
// it. Comments stay short and only say what the name cannot: units, what empty
// means, what changes only take effect later.
export const Config: Schema<Config> = Schema.object({
  token: Schema.string()
    .role('secret')
    .description('访问令牌')
    .comment('classic token，勾 notifications 和 repo；读通知、发评论都用它，评论会以这个账号的名义出现')
    .default(''),
  apiBaseUrl: Schema.string()
    .description('API 地址')
    .comment('GitHub Enterprise 填自己的，公共 GitHub 不用改')
    .default('https://api.github.com'),
  repos: Schema.array(Schema.string())
    .description('仓库白名单')
    .comment('owner/repo；留空就跟通知走，通知里有哪个仓库就有哪个')
    .default([]),
  mention: Schema.string()
    .description('唤醒名')
    .comment('评论里 @ 这个名字才回它，不带 @；留空就用上面令牌所属账号的用户名')
    .default(''),
  pollIntervalMs: Schema.natural()
    .min(15_000)
    .description('轮询间隔')
    .comment(
      '毫秒；GitHub 没有推送，只能问了才知道；令牌每小时有 5000 次额度，别调太低',
    )
    .default(60_000),
  reconnectDelayMs: Schema.natural()
    .min(1000)
    .description('重试间隔')
    .comment('毫秒；GitHub 没说明原因就失败时，等这么久再问一次')
    .default(15_000),
  requestTimeoutMs: Schema.natural()
    .min(1000)
    .description('请求超时')
    .comment('毫秒，单个 API 调用等多久')
    .default(15_000),
})

/** The instance name a single configured account reports as. */
export const INSTANCE = 'default'

/** How this row's fields are grouped on the settings page. */
export const CONFIG_GROUPS: readonly SettingsGroupClaim[] = [
  { row: name, title: '令牌', fields: ['token'] },
  { row: name, title: '范围', fields: ['repos', 'mention'] },
  { row: name, title: '轮询', fields: ['apiBaseUrl', 'pollIntervalMs', 'reconnectDelayMs', 'requestTimeoutMs'] },
]

export function apply(ctx: Context, config: Config): void {
  // Claimed before anything can return early: a row with no token is exactly when
  // somebody needs to open the settings page and paste one.
  claimSettingsSection(ctx, {
    id: 'github',
    title: 'GitHub',
    order: 21,
    group: '适配器',
    entries: [name],
    groups: CONFIG_GROUPS,
  })

  if (config.token.trim() === '') {
    // Loud, but not fatal: a profile may legitimately ship this row disabled and
    // fill the token in later. Nothing is started, so nothing enters a retry loop.
    console.warn('[super110/github] token is empty; no GitHub connection will be made')
    return
  }

  const factory: SourceFactory = {
    kind: GITHUB_KIND,
    create: (instance, raw, host) => {
      const options = raw as Config
      return new GitHubSource(
        {
          instance,
          token: options.token,
          apiBaseUrl: options.apiBaseUrl,
          pollIntervalMs: options.pollIntervalMs,
          reconnectDelayMs: options.reconnectDelayMs,
          requestTimeoutMs: options.requestTimeoutMs,
          mention: options.mention,
          repos: options.repos,
        },
        host,
      )
    },
  }

  ctx.super110.registerSource(factory)

  ctx.effect(() => {
    let disposed = false
    void ctx.super110.startSource(GITHUB_KIND, INSTANCE, config).catch((error: unknown) => {
      if (!disposed) console.error('[super110/github] failed to start:', error)
    })
    return async () => {
      disposed = true
      await ctx.super110.stopSource(GITHUB_KIND, INSTANCE)
    }
  })
}
