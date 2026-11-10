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
import { GitHubSource, NO_CREDENTIAL } from './source.ts'
import { ghStoredToken, githubTool } from './tools.ts'

export * from './api.ts'
export * from './normalize.ts'
export * from './source.ts'
export * from './tools.ts'
export * from './wire.ts'

export const name = 'super110-github'

/** The core owns admission and routing; the tool layer needs a registry to register into. */
export const inject = ['super110', 'tools']

export interface Config {
  /** A personal access token. Every read and every comment is made as its owner. */
  token: string
  /** API root. */
  apiBaseUrl: string
  /**
   * `owner/repo` to watch directly.
   *
   * A named repository is polled whether or not GitHub sends a notification,
   * because GitHub never notifies an account about its own repository's own
   * traffic — commenting on your own issue tells nobody. Empty means only the
   * notification stream, which is every thread somebody else brought this
   * account into.
   */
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
    // The whole value of this field is the word *inside*: gh is shared, and an
    // operator who thinks filling this in will log their own shell out of
    // GitHub will not fill it in. The link opens the token form with both scopes
    // already ticked, so "勾 notifications 和 repo" stops being an instruction
    // somebody has to follow correctly and becomes something already true.
    .comment('只给这个插件用，你自己的 gh 账号不受影响；留空就借本机已登录的那个。要自建就[建 classic token](https://github.com/settings/tokens/new?scopes=repo,workflow,notifications,read:org,gist&description=Super-110)，权限已经勾齐')
    .default(''),
  apiBaseUrl: Schema.string()
    .description('API 地址')
    .comment('GitHub Enterprise 填自己的，公共 GitHub 不用改')
    .default('https://api.github.com'),
  repos: Schema.array(Schema.string())
    .description('仓库白名单')
    .comment('owner/repo；填了就主动盯这几个仓库的 issue，没人通知也看得见；留空只跟通知走')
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

  // The token the source runs on, once one has been found. The tool reads it too,
  // so a deployment has one credential answer rather than two.
  let live: string | undefined = config.token.trim() === '' ? undefined : config.token.trim()

  // Registered before anything can return early: `gh` works off whatever
  // credential the machine already holds, so the tool is usable even when this
  // adapter is not listening to anything yet.
  ctx.effect(() =>
    ctx.tools.register(
      githubTool({
        token: () => live,
      }),
    ),
  )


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

  // Registered as an effect, not as a bare call: the registry refuses a second
  // registration of the same kind, so a hot reload that left the old factory
  // behind would make the reloaded plugin throw on its first line and die —
  // with the dead kind still listed as if something were serving it.
  ctx.effect(() => ctx.super110.registerSource(factory))

  ctx.effect(() => {
    let disposed = false
    void (async () => {
      // Configured first, then whatever `gh auth login` already stored: an
      // operator who has the GitHub CLI set up should not have to paste a
      // second copy of the same credential into a form.
      const token = live ?? (await ghStoredToken())
      if (token === undefined) {
        // Loud, and still started: the card is the only place this adapter says
        // what is missing, and a source that never started has no card to say it
        // on. It stays down with this sentence until a token shows up.
        console.warn('[super110/github] ' + NO_CREDENTIAL)
      }
      live = token
      await ctx.super110.startSource(GITHUB_KIND, INSTANCE, { ...config, token: token ?? '' })
    })().catch((error: unknown) => {
      if (!disposed) console.error('[super110/github] failed to start:', error)
    })
    return async () => {
      disposed = true
      await ctx.super110.stopSource(GITHUB_KIND, INSTANCE)
    }
  })
}
