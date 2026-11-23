/**
 * Super-110 orchestration layer.
 *
 * The 110 in the name is the robot: eleven 「灵」, read as **十一灵**.
 * The Super in the name is not "better" — it is *above*: this layer sits on top
 * of the agents that do the work, dispatching to them and speaking for them.
 *
 * @module @super110/core
 */

import { mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { Super110 } from './service.ts'
import { createLocalGuestBrowser, createLocalGuestDesktop, type LocalGuestBrowserOptions, type LocalGuestDesktopAction } from './external/local-providers.ts'
import { reportTool } from './tools/report.ts'
import { claimSettingsSection, type SettingsGroupClaim } from './settings-slot.ts'

export * from './agent/message-source.ts'
export * from './agent/default-route.ts'
export * from './agent/super-session.ts'
export * from './agent/supervisors.ts'
export * from './ingest/gate.ts'
export * from './journal/ledger.ts'
export * from './outbound/reply.ts'
export * from './outbound/router.ts'
export * from './tools/history.ts'
export * from './tools/reply.ts'
export * from './tools/peek.ts'
export * from './tools/report.ts'
export * from './tools/tell.ts'
export * from './tools/wait.ts'
export * from './domain/model.ts'
export * from './domain/stage.ts'
export * from './domain/store.ts'
export * from './permission/index.ts'
export * from './settings-slot.ts'
export * from './prompt/persona.ts'
export * from './service.ts'
export type * from './external/contract.ts'
export type { ApprovedGuestBrowser, ApprovedGuestDesktop, DesktopApproval, DesktopRequest, GuestOperation } from './external/capabilities.ts'
export { createLocalGuestBrowser, createLocalGuestDesktop } from './external/local-providers.ts'
export type { LocalGuestBrowserOptions, LocalGuestDesktopOptions } from './external/local-providers.ts'
export * from './source/contract.ts'
export * from './source/registry.ts'
export * from './source/traffic.ts'
export * from './testing/contract.ts'

export const name = 'super110-core'

/**
 * Every seam the resident session needs. Declaring them means the plugin simply
 * does not activate in a profile that lacks them, instead of half-starting.
 */
export const inject = ['agents', 'subagents', 'workspaceRegistry', 'permissionPresets', 'sessionTitle', 'systemPrompt', 'tools']

/**
 * Share of the context window the provider-reported prompt may fill before a
 * checkpoint is taken. dsh's own 0.8 is applied to a heuristic that prices this
 * deployment's Chinese at a quarter of its real cost, so the equivalent real
 * pressure is far lower — three quarters leaves room for the summarization call
 * itself, which carries most of the same history.
 */
const PRESSURE_RATIO = 0.75

export interface Config {
  /**
   * Where Super-110 keeps its state. Empty resolves to `<DSH_HOME>/super110`
   * so a shared repository never bakes in a machine-specific path.
   */
  stateDir: string
  /** Days of message ledger the panel can read back. */
  ledgerDays: number
  /** Worker slots. One extra reserved slot for a person is added on top. */
  maxWorkers: number
  /** Watchdog: a ticket whose heartbeat is older than this is stalled. */
  heartbeatTimeoutMs: number
  /** Watchdog: wall clock allowed for one worker turn. */
  workerTurnTimeoutMs: number
  /** Watchdog: background jobs are reaped after this long. */
  backgroundJobLimitMs: number
  /** Watchdog: a running worker whose session log has not advanced for this long looks stuck. */
  workerStallTimeoutMs: number
  /** Watchdog: a Super turn running longer than this is cancelled. */
  superTurnTimeoutMs: number
  /** How often the watchdog sweeps. */
  watchdogIntervalMs: number
  /** Tool rounds allowed in one Super turn. */
  maxToolRounds: number
  /**
   * The directory workers open in, shared by every ticket.
   *
   * Empty resolves to `<stateDir>/workspace`. It is a place to *put* a working
   * copy — a worker clones the repository it needs in here rather than being
   * handed one, because which repository a ticket needs is the ticket's business
   * and not this deployment's.
   */
  workerWorkspace: string
  /** Opt in only in an isolated, trusted NearBot Guest composition. */
  externalRuntime?: boolean
  /** Both capabilities are absent by default; only the trusted Guest profile can configure them. */
  guestBrowser?: LocalGuestBrowserOptions | null
  guestDesktop?: {
    display: string
    xAuthorityPath: string
    apps: Record<string, { wmClass: string; actions: LocalGuestDesktopAction[] }>
  } | null
  /** Markdown accepted by one `md2img` call. */
  md2imgMaxMarkdownChars: number
  /**
   * How many earlier messages of the conversation ride along with a wake-up.
   *
   * Ambient traffic is dropped before it reaches the model, so a person's
   * second sentence would otherwise arrive with no first sentence. 0 turns
   * the read off entirely and costs no round trip.
   */
  leadUpCount: number
  /** Output token ceiling per request. Reasoning spends from the same budget. */
  maxOutputTokens: number
  /**
   * Reasoning strength for workers.
   *
   * The route itself is not configured here: Super and its workers run on the
   * harness's own default model (`agentDefaultModel`), which a person picks once
   * in 十一灵 → 设置. This field only decides how hard a worker thinks on that
   * route; empty inherits whatever the parent turn is running with.
   */
  workerReasoningEffort: '' | 'off' | 'low' | 'high'
  /** Permission preset applied to the Super session. */
  permissionPreset: string
  /**
   * Agent preset a worker is spawned with. This is the only lever that gives a
   * worker more tools than Super — `spawn` is the only subagent provider that
   * accepts an independent preset.
   */
  workerAgentPreset: string
  /**
   * Preset the resident session is created with. Both presets are PTC-shaped;
   * they differ only in which tools exist at all.
   *
   * A preset is bound to a session at creation, so changing this only affects a
   * session that is created after the change. An existing session keeps the
   * assembly it was born with.
   */
  superAgentPreset: string
  /** Owner uids: privileged operations and sensitive files. */
  owners: string[]
  /**
   * Uids allowed to do what an owner may do, without being an owner.
   *
   * `owners` stays the short list that also guards sensitive files; this is the
   * wider list handed to the people who run rooms.
   */
  admins: string[]
  /**
   * Capability to minimum role, overriding the built-in table.
   *
   * Keyed by capability (`chat.wake`, `ticket.control`, ...), valued by role
   * (`guest`, `member`, `admin`, `owner`). An unknown key or an unknown role is
   * ignored rather than guessed at, so a typo neither tightens nor opens a door.
   */
  permissionPolicy: Record<string, string>
  /** Groups where only an admin (or an owner) may wake the bot. */
  adminOnlyGroups: string[]
  /** Replaces the built-in persona when non-empty. */
  persona: string
  /**
   * Which way {@link Config.listen} is read.
   *
   * An allowlist says which conversations exist for the bot; a denylist says
   * which ones do not. Both are the same field because they answer the same
   * question — "is this thread mine" — and a deployment picks one answer.
   */
  listenMode: 'allowlist' | 'denylist'
  /**
   * The conversations the bot belongs in, read the way {@link Config.listenMode}
   * says.
   *
   * An entry is a bare channel id, which covers that id on every platform and in
   * every kind of conversation, or the full
   * `source:instance:channel:channelId` address, which covers one conversation.
   * The panel and the tickets print the full address, so it can be copied from
   * there.
   */
  listen: string[]
}

// Every field carries two strings, and they are not interchangeable: the
// description is its *name* on the settings page, the comment is the one line
// under it. Gluing a parenthetical onto a name (状态目录（留空用 …）) reads as
// neither. Comments stay short and only say what the name cannot: units,
// what empty means, what changes only take effect later.
export const Config: Schema<Config> = Schema.object({
  externalRuntime: Schema.boolean().default(false),
  guestBrowser: Schema.union([Schema.const(null), Schema.object({
    sites: Schema.dict(Schema.string()).required(),
    executablePath: Schema.string(),
  })]).default(null),
  guestDesktop: Schema.union([Schema.const(null), Schema.object({
    display: Schema.string().required(),
    xAuthorityPath: Schema.string().required(),
    apps: Schema.dict(Schema.object({
      wmClass: Schema.string().required(),
      actions: Schema.array(Schema.union(['status', 'activate'])).required(),
    })).required(),
  })]).default(null),
  stateDir: Schema.string()
    .description('状态目录')
    .comment('留空用 DSH_HOME/super110')
    .default(''),
  ledgerDays: Schema.natural()
    .min(1)
    .max(90)
    .description('流水保留')
    .comment('面板能往前翻几天的消息流水')
    .default(7),
  maxWorkers: Schema.natural()
    .min(1)
    .max(16)
    .description('工人数')
    .comment('同时干活的工人数；另外还给真人留一个位置')
    .default(3),
  heartbeatTimeoutMs: Schema.natural()
    .min(1000)
    .description('卡住判定')
    .comment('票据超过这么久没有回报就算卡住（毫秒）')
    .default(60_000),
  workerTurnTimeoutMs: Schema.natural()
    .min(1000)
    .description('单个工人超时')
    .comment('一个工人一次最多干多久（毫秒）')
    .default(600_000),
  workerStallTimeoutMs: Schema.natural()
    .min(1000)
    .description('会话停滞')
    .comment('工人的会话日志多久没有新事件算真卡住；只提醒不打断（毫秒）')
    .default(180_000),
  backgroundJobLimitMs: Schema.natural()
    .min(1000)
    .description('后台任务回收')
    .comment('后台任务跑过这么久就被收掉（毫秒）')
    .default(1_800_000),
  superTurnTimeoutMs: Schema.natural()
    .min(1000)
    .description('上级思考超时')
    .comment('十一灵一次思考最多多久（毫秒）')
    .default(900_000),
  watchdogIntervalMs: Schema.natural()
    .min(500)
    .description('巡检间隔')
    .comment('看门狗多久巡一次（毫秒）')
    .default(5000),
  maxToolRounds: Schema.natural()
    .min(1)
    .max(200)
    .description('工具轮数上限')
    .comment('一次回话里最多调几轮工具')
    .default(20),
  workerWorkspace: Schema.string()
    .description('工人工作区')
    .comment('下属干活时所在的目录，所有票共用；留空用 <stateDir>/workspace')
    .default(''),
  md2imgMaxMarkdownChars: Schema.natural()
    .min(1)
    .description('转图字数上限')
    .comment('一次 md2img 最多接收多少 markdown 字')
    .default(8_000),
  leadUpCount: Schema.natural()
    .description('上文条数')
    .comment('叫醒我时带回前几句；0 表示不带')
    .default(8),
  maxOutputTokens: Schema.natural()
    .min(1)
    .description('输出上限')
    .comment('单次请求的 token 上限，思考也从这里花')
    .default(32_768),
  workerReasoningEffort: Schema.union(['', 'off', 'low', 'high'])
    .description('工人思考等级')
    .comment('空表示跟随上级这一轮')
    .default(''),
  // The three preset fields declare a string and a role, not an enumeration:
  // which presets exist is decided at load time by whoever registered them, so
  // writing the list here would go stale the moment a package is added. The
  // role is what lets the settings form ask the running process instead.
  permissionPreset: Schema.string()
    .role('permission-preset')
    .description('上级权限预设')
    .comment('十一灵自己的会话用哪个 DSH 权限预设')
    .default('workspace-write'),
  workerAgentPreset: Schema.string()
    .role('preset')
    .description('工人预设')
    .comment('换预设是让工人比上级多拿工具的唯一办法')
    .default('super110-worker'),
  superAgentPreset: Schema.string()
    .role('preset')
    .description('上级预设')
    .comment('只对新建的会话生效，已开的会话保持原来的装配')
    .default('super110-router'),
  owners: Schema.array(Schema.string())
    .description('主人')
    .comment('一行一个；写成 onebot:10001 就只在那一个平台算主人，光写数字等于每个平台都算。敏感文件也只认这里')
    .default([]),
  admins: Schema.array(Schema.string())
    .description('管理员')
    .comment('一行一个，写法同主人；能做主人的事，但不是主人')
    .default([]),
  permissionPolicy: Schema.dict(Schema.string())
    .description('权限覆盖')
    .comment('能力=角色，一行一条，例如 chat.wake=admin')
    .default({}),
  adminOnlyGroups: Schema.array(Schema.string())
    .description('仅管理员群')
    .comment('这些群里只有管理员和主人能唤醒')
    .default([]),
  persona: Schema.string()
    .description('人设')
    .comment('留空用内置人设')
    .role('multiline')
    .default(''),
  listenMode: Schema.union(['allowlist', 'denylist'])
    .description('名单模式')
    .comment('白名单：只回应名单里的会话；黑名单：名单之外都回应')
    .default('allowlist'),
  listen: Schema.array(Schema.string())
    .description('会话名单')
    .comment('一行一个，群和私聊都写在这里；只写 id 就是每个平台都算')
    .default([]),
})

/**
 * How this row's fields are grouped on the settings page.
 *
 * Named here, next to the schema it describes, because it is a statement about
 * *these* fields: all of them are one flat column of numbers otherwise.
 * The names are the schema's own top-level keys — a field left out still shows,
 * in a trailing block, so this list cannot hide one by omission.
 *
 * Grouping the Config itself (`Schema.object({ limits: … })`) would say the same
 * thing at the cost of moving every `config.x` in this package.
 */
export const CONFIG_GROUPS: readonly SettingsGroupClaim[] = [
  { row: name, title: '专用 Guest', fields: ['externalRuntime', 'guestBrowser', 'guestDesktop'] },
  { row: name, title: '存储', fields: ['stateDir', 'ledgerDays'] },
  { row: name, title: '规模', fields: ['maxWorkers', 'maxToolRounds', 'maxOutputTokens', 'workerWorkspace'] },
  {
    row: name,
    title: '超时与巡检',
    fields: [
      'heartbeatTimeoutMs',
      'workerTurnTimeoutMs',
      'workerStallTimeoutMs',
      'backgroundJobLimitMs',
      'superTurnTimeoutMs',
      'watchdogIntervalMs',
    ],
  },
  { row: name, title: '回话', fields: ['md2imgMaxMarkdownChars', 'leadUpCount'] },
  { row: name, title: '人设', fields: ['persona'] },
  {
    row: name,
    title: '谁能用',
    fields: ['listenMode', 'listen', 'adminOnlyGroups', 'owners', 'admins', 'permissionPolicy'],
  },
  {
    row: name,
    title: '派单',
    fields: ['superAgentPreset', 'workerAgentPreset', 'workerReasoningEffort', 'permissionPreset'],
  },
]

/**
 * Resolve the state directory: an explicit value wins; otherwise the profile's
 * `DSH_HOME` (falling back to `~/.dsh`) holds a `super110` directory.
 *
 * @param configured - the configured `stateDir`, possibly empty.
 * @param env - environment to read `DSH_HOME` from; injected for tests.
 * @returns an absolute directory path.
 */
export function resolveStateDir(configured: string, env: NodeJS.ProcessEnv = process.env): string {
  const trimmed = configured.trim()
  if (trimmed.length > 0) return isAbsolute(trimmed) ? trimmed : resolve(trimmed)
  const home = env.DSH_HOME && env.DSH_HOME.trim().length > 0 ? env.DSH_HOME : join(homedir(), '.dsh')
  return join(home, 'super110')
}

/**
 * Resolve the state directory and create it.
 *
 * Split from {@link apply} so the filesystem effect is testable without a
 * cordis context.
 *
 * @param configured - the configured `stateDir`, possibly empty.
 * @param env - environment to read `DSH_HOME` from.
 * @returns the absolute directory that now exists.
 */
export function prepareStateDir(configured: string, env: NodeJS.ProcessEnv = process.env): string {
  const dir = resolveStateDir(configured, env)
  mkdirSync(dir, { recursive: true })
  return dir
}

export function apply(ctx: Context, config: Config): void {
  const enableBrowser = config.guestBrowser != null
  const enableDesktop = config.guestDesktop != null
  if (config.externalRuntime !== true && (enableBrowser || enableDesktop)) {
    throw new Error('Guest capabilities require externalRuntime')
  }
  const browser = enableBrowser ? createLocalGuestBrowser(config.guestBrowser!) : undefined
  const desktop = enableDesktop ? createLocalGuestDesktop(config.guestDesktop!) : undefined
  const stateDir = prepareStateDir(config.stateDir)
  const service = new Super110(ctx, { config, stateDir })
  service.installGuestBoundaries(ctx)
  if (browser !== undefined) ctx.effect(() => service.guestCapabilities!.registerBrowser(browser))
  if (desktop !== undefined) ctx.effect(() => service.guestCapabilities!.registerDesktop(desktop))

  // This package's own page in the settings rail. One section per package, not
  // one per deployment: the fields of a package are what a package knows how
  // to describe, and a shared section would have to be edited by whoever adds
  // the next one.
  claimSettingsSection(ctx, {
    id: 'core',
    title: '核心',
    order: 10,
    entries: [name],
    groups: CONFIG_GROUPS,
  })

  // Compaction on the provider's own numbers.
  //
  // dsh decides when to compact by comparing the token meter's heuristic price
  // against the context window, and that price is 4 characters per token. This
  // deployment speaks Chinese, where a character is roughly a token: a live
  // session measured 92k by the heuristic while the gateway reported 595k. The
  // meter's number never reaches the threshold, so nothing is ever compacted,
  // and the session grows until pi-ai refuses it with CONTEXT_WINDOW_EXCEEDED.
  //
  // The pressure projection does hold the provider's own usage — it is what the
  // composer's percentage reads — so the checkpoint is taken from there, at
  // three quarters of the window. `compactIfNeeded` is the engine's public
  // entry point, so this stays a caller of dsh rather than a second copy of it.
  const meter = ctx as unknown as {
    get(name: string): { contextPressure(session: unknown): { pressureTokens?: number; contextWindow?: number } } | undefined
  }
  const engine = ctx as unknown as {
    get(name: string): { compactIfNeeded(agent: unknown, trigger: 'context-overflow', signal: AbortSignal): Promise<unknown> } | undefined
  }
  ctx.on('agent/pre-step', async ({ agent, signal }, next) => {
    const compaction = engine.get('compaction')
    const pressure = meter.get('tokenMeter')?.contextPressure(agent.session)
    const { pressureTokens, contextWindow } = pressure ?? {}
    if (compaction === undefined) return next()
    if (pressureTokens === undefined || contextWindow === undefined) return next()
    if (pressureTokens < contextWindow * PRESSURE_RATIO) return next()
    try {
      const result = await compaction.compactIfNeeded(agent, 'context-overflow', signal)
      if (result !== null) {
        console.error(`[super110] compacted at ${pressureTokens}/${contextWindow} prompt tokens`)
      }
    } catch (error: unknown) {
      // The request still goes out: an uncompacted step may still fit, and
      // failing it here would turn a recoverable session into a dead one.
      console.error('[super110] compaction failed; the request still goes out:', error)
    }
    return next()
  }, { prepend: true })

  // The worker's mouth. Global on purpose: the global layer is the only one a
  // worker inherits without configuration, and the resident session's own
  // boundary (SUPERVISOR_ALLOW) keeps it away from the side that must not have
  // it. A per-session registration would reach the router and nothing else —
  // see AGENTS.md, "工具放哪一层".
  //
  // Inside `effect`, like every other global registration in this repository: a
  // reloaded plugin that left its old registration behind would hand the model
  // two tools with one name.
  ctx.effect(() => ctx.tools.register(reportTool({ reportFromWorker: (input) => service.reportFromWorker(input) })))

  // Open the resident session eagerly: it is the address every inbound message
  // goes to, so a failed open must be visible at startup rather than on the
  // first message. The disposer covers both the pending open and the handle.
  ctx.effect(() => {
    let disposed = false
    void service.start().catch((error: unknown) => {
      // Not a degraded mode: the resident session is the only place an inbound
      // message can land, so the bot keeps every platform connection alive and
      // answers none of them. Reported as an error rather than a warning for
      // that reason, and left non-fatal so the WebUI still comes up and the
      // reason can be read from a browser.
      if (!disposed) console.error('[super110] resident session did not open; inbound messages will fail:', error)
    })
    // The panel is its own package (@super110/panel): a view is not part of the
    // orchestration core, and a deployment that wants no page simply does not
    // install one.
    const stopWatchdog = service.startWatchdog()
    return async () => {
      disposed = true
      stopWatchdog()
      await service.dispose()
    }
  })
}
