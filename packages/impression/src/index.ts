/**
 * `@super110/impression` — one dossier per person, maintained at night.
 *
 * The memory tree next door answers "what is true about this situation". This
 * package answers "who am I talking to": who they are, what they have been
 * doing, how they talk, what sets them off. Two lifetimes, two stores — a rule
 * expires when the situation changes, a person keeps changing.
 *
 * The split that matters is the write path. Nothing in the live conversation
 * writes a dossier: the model may *ask* ({@link impressionTool}) and a night may
 * *decide* ({@link impressionTask}). That is the same boundary the memory
 * package draws, and for the same reason — a claim made mid-conversation is
 * made by the worst available judge.
 *
 * @module @super110/impression
 */

import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { claimSettingsSection, type SettingsGroupClaim, type Super110 } from '@super110/core'
import type { DreamTaskRegistry } from '@super110/dreaming'
import type { MemoryStore } from '@super110/memory'
import { ImpressionStore } from './store.ts'
import { impressionTask } from './task.ts'
import { impressionTool } from './tool.ts'

export * from './store.ts'
export * from './task.ts'
export * from './tool.ts'

export const name = 'super110-impression'

/**
 * `dreamTasks` is required, not optional.
 *
 * A dossier is written by a night and by nothing else, so a deployment without
 * the dreaming package has nowhere to put one — activating here would register a
 * tool that can only ever answer "没有这个人的档案".
 */
export const inject = ['tools', 'super110', 'dreamTasks']

export interface Config {
  /** Where the dossiers live. Empty follows the memory tree beside them. */
  root: string
  /** Days since the last pass before a quiet window is still worth reading. */
  idleDays: number
  /** Messages one person needs before a file is worth writing. */
  minEvents: number
  /** How many people one night may write about. */
  maxPeople: number
  /** Output cap for the impression session. */
  maxTokens: number
  /** `provider/model`; empty uses the deployment default. */
  model: string
  /** Agent preset the impression session mounts; it needs a file reader. */
  agentPreset: string
}

/** One Bot, as far as dossiers are concerned. */
interface BotLike {
  readonly stateDir: string
  /** False when this Bot keeps its own subtree under `bots/<id>`. */
  readonly legacyState?: boolean
  /** The memory tree this Bot published, when the memory package is mounted. */
  readonly memory?: MemoryStore
}

declare module '@super110/core' {
  interface Super110 {
    /** The dossiers this package installed on the service. */
    readonly impressions?: ImpressionStore
  }
}

const CONFIG_GROUPS: SettingsGroupClaim[] = [
  { row: 'super110-impression', title: '节奏', fields: ['idleDays', 'minEvents', 'maxPeople'] },
  { row: 'super110-impression', title: '存储与预算', fields: ['root', 'maxTokens', 'model', 'agentPreset'] },
]

export function apply(ctx: Context, config: Config): void {
  claimSettingsSection(ctx, {
    id: 'impression',
    title: '印象',
    order: 13,
    entries: ['super110-impression'],
    groups: CONFIG_GROUPS,
  })

  const core = ctx.super110 as Super110 & {
    readonly bots?: { list(): readonly string[]; get(id: string): unknown }
    useBots?(hook: (bot: BotLike) => () => void): () => void
  }

  // Dossiers belong to a Bot, exactly like the memory tree beside them. The
  // panel asks a Bot-scoped service for them, so a store parked on the
  // container would be a directory nobody looks at.
  const mountBot = (bot: BotLike): (() => void) => {
    const store = new ImpressionStore({
      root: () => join(memoryRootOf(bot, bot.legacyState === false ? '' : config.root), 'people'),
      isTombstoned: (entry) => bot.memory?.isTombstoned(entry) ?? false,
    })
    Object.defineProperty(bot, 'impressions', { value: store, configurable: true, enumerable: false })
    return () => Reflect.deleteProperty(bot, 'impressions')
  }
  if (typeof core.useBots === 'function') {
    ctx.effect(() => core.useBots!((bot) => mountBot(bot)))
  } else {
    ctx.effect(() => mountBot(core as unknown as BotLike))
  }

  /**
   * The dossiers a conversation is talking about.
   *
   * One Bot per deployment is the shape every deployment has today, and a tool
   * body cannot see which Bot its caller belongs to — the execution context
   * stops at the tool, well above the agent. So the single Bot is the answer,
   * with `default` preferred when a deployment really does run several.
   */
  const storeInUse = (): ImpressionStore | undefined => {
    if (core.bots === undefined) return core.impressions
    const ids = core.bots.list()
    const id = ids.length === 1 ? ids[0] : ids.includes('default') ? 'default' : ids[0]
    if (id === undefined) return undefined
    return (core.bots.get(id) as { impressions?: ImpressionStore } | undefined)?.impressions
  }

  // Global registration, on purpose: a worker is as likely to need "how do I
  // talk to this person" as the router is, and a preset cannot hand a tool to
  // one side without the other. The router reaches it through SUPERVISOR_ALLOW.
  ctx.effect(() => ctx.tools.register(impressionTool(storeInUse)))

  const tasks = (ctx as unknown as { dreamTasks?: DreamTaskRegistry }).dreamTasks
  if (tasks === undefined) return
  ctx.effect(() =>
    tasks.add(
      impressionTask({
        store: storeInUse,
        idleDays: config.idleDays,
        minEvents: config.minEvents,
        maxPeople: config.maxPeople,
        budget: { maxTokens: config.maxTokens, model: config.model, agentPreset: config.agentPreset },
      }),
    ),
  )
}

export const Config: Schema<Config> = Schema.object({
  root: Schema.string()
    .description('档案目录')
    .comment('留空用 <记忆目录>/people')
    .default(''),
  idleDays: Schema.natural().min(1).description('间隔').comment('距上次整理多少天算该整理了').default(1),
  minEvents: Schema.natural().min(1).description('证据下限').comment('一个人在窗口里至少说几条才建档').default(2),
  maxPeople: Schema.natural().min(1).description('人数上限').comment('一晚最多写几个人').default(8),
  maxTokens: Schema.natural().min(1).description('输出上限').comment('印象会话一次能写多少 token').default(12_000),
  model: Schema.string().description('模型').comment('写成 provider/model，留空用部署默认').default(''),
  agentPreset: Schema.string()
    .description('预设')
    .comment('印象会话挂哪套工具，默认那套只有读写文件')
    .default('super110-dreamer'),
})

/**
 * Where the dossiers live.
 *
 * An explicit root wins; empty follows the memory tree, which is the tree a
 * person actually reads. Two answers to "where does memory live" is how a
 * deployment ends up with dossiers nobody opens.
 */
function memoryRootOf(bot: BotLike, configured: string): string {
  const trimmed = configured.trim()
  if (trimmed !== '') return resolve(trimmed)
  return bot.memory?.root ?? join(bot.stateDir, 'memory')
}