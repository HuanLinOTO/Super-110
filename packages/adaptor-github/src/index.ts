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
import { webBaseOf } from './device.ts'
import { GitHubSource, type SignInOptions } from './source.ts'
import { ghStoredToken, githubTool } from './tools.ts'

export * from './api.ts'
export * from './device.ts'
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
  /** An OAuth App client id. With one, a code replaces pasting a token at all. */
  oauthClientId: string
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
    // The whole value of this field is the word *inside*: gh is shared, and an
    // operator who thinks filling this in will log their own shell out of
    // GitHub will not fill it in. The link opens the token form with both scopes
    // already ticked, so "勾 notifications 和 repo" stops being an instruction
    // somebody has to follow correctly and becomes something already true.
    .comment('只给这个插件用，你自己的 gh 账号不受影响；留空就借本机已登录的那个。要自建就[建 classic token](https://github.com/settings/tokens/new?scopes=notifications,repo&description=Super-110)，这两个权限已经勾好')
    .default(''),
  oauthClientId: Schema.string()
    .description('登录 client id')
    .comment('填了就不用粘令牌：去[建一个 OAuth App](https://github.com/settings/applications/new)勾上 Enable Device Flow，把它的 Client ID 贴这里。它没有配套的密钥，写出来也不怕')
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
  { row: name, title: '令牌', fields: ['token', 'oauthClientId'] },
  { row: name, title: '范围', fields: ['repos', 'mention'] },
  { row: name, title: '轮询', fields: ['apiBaseUrl', 'pollIntervalMs', 'reconnectDelayMs', 'requestTimeoutMs'] },
]

/** One addressable profile patch row, as the host config editor holds it. */
interface ConfigRow {
  readonly entry: {
    readonly options: { readonly id: string; readonly name: string; readonly config?: unknown }
  }
}

/**
 * The host config editor, reduced to the two calls this adapter makes.
 *
 * Structural rather than imported from the panel: this package must compile and
 * ship whether or not anything in the deployment can draw a form.
 */
interface ConfigEditor {
  configuration(): readonly ConfigRow[]
  edit(
    entry: ConfigRow['entry'],
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>
}

/**
 * Read one host service without declaring it in `inject`.
 *
 * A headless deployment has no config editor, and demanding one would cost this
 * adapter its activation to gain a form nobody can open.
 *
 * @param ctx - the plugin context.
 * @param service - host service name.
 * @returns the service, or undefined when this profile has none.
 */
function hostService<T>(ctx: Context, service: string): T | undefined {
  const getter = (ctx as unknown as { get?: (name: string, strict?: boolean) => unknown }).get
  return typeof getter === 'function' ? (getter.call(ctx, service, false) as T | undefined) : undefined
}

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

  const clientId = config.oauthClientId.trim()
  // Absent keeps this row on the pasted-token path. Present lets the source ask
  // for one itself, which turns the settings page into a page that hands out a
  // code instead of one that asks for a secret.
  const signIn: SignInOptions | undefined =
    clientId === ''
      ? undefined
      : {
          clientId,
          webBaseUrl: webBaseOf(config.apiBaseUrl),
          // Space separated, which is what this one endpoint wants even though
          // every other GitHub surface takes commas.
          scope: 'repo notifications',
        }

  /**
   * Keep a token the device flow just produced.
   *
   * Written back through the host config editor rather than held in memory: a
   * login that lasts until the next restart asks the person to do the same thing
   * on every boot, and there is exactly one writer in this process that
   * validates, locks and reloads a row.
   */
  const persist = async (token: string): Promise<void> => {
    live = token
    const editor = hostService<ConfigEditor>(ctx, 'configEditor')
    if (editor === undefined) return
    const row = editor.configuration().find((entry) => entry.entry.options.id === name)
    if (row === undefined) return
    await editor.edit(row.entry, (current) => ({ ...current, token }))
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
          ...(signIn === undefined ? {} : { signIn }),
          onToken: persist,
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
      if (token === undefined && signIn === undefined) {
        // Loud, but not fatal: a profile may legitimately ship this row disabled
        // and fill the token in later. Nothing started, so no retry loop.
        console.warn('[super110/github] no token: paste one here, run `gh auth login` and let this row borrow that credential, or fill in a client id')
        return
      }
      live = token
      // Started even without a token when an OAuth App is configured: the card is
      // where the code has to appear, so the thing that shows it has to be running
      // before there is one to show.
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
