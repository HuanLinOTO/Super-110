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

export * from './agent/message-source.ts'
export * from './agent/super-session.ts'
export * from './ingest/gate.ts'
export * from './outbound/reply.ts'
export * from './outbound/router.ts'
export * from './tools/reply.ts'
export * from './tools/wait.ts'
export * from './domain/model.ts'
export * from './domain/stage.ts'
export * from './domain/store.ts'
export * from './permission/index.ts'
export * from './prompt/persona.ts'
export * from './service.ts'
export * from './agent/super-session.ts'
export * from './source/contract.ts'
export * from './source/registry.ts'

export const name = 'super110-core'

/**
 * Every seam the resident session needs. Declaring them means the plugin simply
 * does not activate in a profile that lacks them, instead of half-starting.
 */
export const inject = ['agents', 'subagents', 'workspaceRegistry', 'permissionPresets', 'sessionTitle', 'systemPrompt']

export interface Config {
  /**
   * Where Super-110 keeps its state. Empty resolves to `<DSH_HOME>/super110`
   * so a shared repository never bakes in a machine-specific path.
   */
  stateDir: string
  /** Worker slots. One extra reserved slot for a person is added on top. */
  maxWorkers: number
  /** Watchdog: a ticket whose heartbeat is older than this is stalled. */
  heartbeatTimeoutMs: number
  /** Watchdog: wall clock allowed for one worker turn. */
  workerTurnTimeoutMs: number
  /** Watchdog: background jobs are reaped after this long. */
  backgroundJobLimitMs: number
  /** Watchdog: a Super turn running longer than this is cancelled. */
  superTurnTimeoutMs: number
  /** How often the watchdog sweeps. */
  watchdogIntervalMs: number
  /** Tool rounds allowed in one Super turn. */
  maxToolRounds: number
  /** Body text longer than this must go out as a `md2img` picture. */
  longDocMinChars: number
  /** Markdown accepted by one `md2img` call. */
  md2imgMaxMarkdownChars: number
  /** Character ceiling for a one-line conclusion. */
  replyMaxChars: number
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
  /**
   * Where the bot may send, as `channel:id` (for example `group:747348481`).
   *
   * Empty means "anywhere it already listens". Setting it is how a test or a
   * staged rollout keeps the bot loud in one room and silent everywhere else,
   * even when the model asks for another.
   */
  sendTargets: string[]
  /** Replaces the built-in persona when non-empty. */
  persona: string
  /** Group ids Super-110 listens to. Empty means it listens to nothing. */
  allowGroups: string[]
  /** Private (direct message) uids Super-110 listens to. Empty means none. */
  allowPrivate: string[]
}

export const Config: Schema<Config> = Schema.object({
  stateDir: Schema.string().description('状态目录（留空用 DSH_HOME/super110）').default(''),
  maxWorkers: Schema.natural().min(1).max(16).description('同时干活的工人数').default(3),
  heartbeatTimeoutMs: Schema.natural().min(1000).description('票据多久没回报算卡住').default(60_000),
  workerTurnTimeoutMs: Schema.natural().min(1000).description('一个工人最多干多久').default(600_000),
  backgroundJobLimitMs: Schema.natural().min(1000).description('后台任务的回收时限').default(1_800_000),
  superTurnTimeoutMs: Schema.natural().min(1000).description('上级一次思考最多多久').default(900_000),
  watchdogIntervalMs: Schema.natural().min(500).description('看门狗巡检间隔').default(5000),
  maxToolRounds: Schema.natural().min(1).max(200).description('一次回话里最多几轮工具').default(20),
  longDocMinChars: Schema.natural().min(1).description('超过多少字要转成图').default(200),
  md2imgMaxMarkdownChars: Schema.natural().min(1).description('转图时最多接收多少 markdown').default(8_000),
  replyMaxChars: Schema.natural().min(1).description('一句话结论的字数上限').default(60),
  maxOutputTokens: Schema.natural().min(1).description('单次请求的输出上限').default(32_768),
  workerReasoningEffort: Schema.union(['', 'off', 'low', 'high']).description('工人的思考等级（空=跟随上级）').default(''),
  permissionPreset: Schema.string().description('上级会话的权限预设').default('workspace-write'),
  workerAgentPreset: Schema.string().description('工人用的预设').default('super110-worker'),
  superAgentPreset: Schema.string().description('上级用的预设').default('super110-router'),
  owners: Schema.array(Schema.string()).description('主人 QQ 号').default([]),
  admins: Schema.array(Schema.string()).description('管理员 QQ 号').default([]),
  permissionPolicy: Schema.dict(Schema.string()).description('能力 → 最低角色（覆盖默认表）').default({}),
  adminOnlyGroups: Schema.array(Schema.string()).description('只许管理员开口的群').default([]),
  sendTargets: Schema.array(Schema.string()).description('允许发送的目标（channel:id）').default([]),
  persona: Schema.string().description('覆盖内置人设（空=用内置）').default(''),
  allowGroups: Schema.array(Schema.string()).description('允许唤醒的群').default([]),
  allowPrivate: Schema.array(Schema.string()).description('允许唤醒的私聊').default([]),
})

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
  const stateDir = prepareStateDir(config.stateDir)
  const service = new Super110(ctx, { config, stateDir })

  // Open the resident session eagerly: it is the address every inbound message
  // goes to, so a failed open must be visible at startup rather than on the
  // first message. The disposer covers both the pending open and the handle.
  ctx.effect(() => {
    let disposed = false
    void service.start().catch((error: unknown) => {
      if (!disposed) console.warn('[super110] resident session open failed:', error)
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
