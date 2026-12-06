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
  /** Where the dossiers live. Empty resolves to `<memory>/people`. */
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

  const core: Super110 = ctx.super110
  // Resolved per call: the memory package publishes its own root during its
  // `apply`, which may run after this one, and a dossier written beside the
  // wrong tree is a dossier nobody reads.
  const memoryRoot = (): string => memoryRootOf(core, config.root)
  const store = new ImpressionStore({
    root: () => join(memoryRoot(), 'people'),
    isTombstoned: (entry) => memoryStoreOf(core)?.isTombstoned(entry) ?? false,
  })

  Object.defineProperty(core, 'impressions', { value: store, configurable: true, enumerable: false })

  // Global registration, on purpose: a worker is as likely to need "how do I
  // talk to this person" as the router is, and a preset cannot hand a tool to
  // one side without the other. The router reaches it through SUPERVISOR_ALLOW.
  ctx.effect(() => ctx.tools.register(impressionTool(store)))

  const tasks = (ctx as unknown as { dreamTasks?: DreamTaskRegistry }).dreamTasks
  if (tasks === undefined) return
  ctx.effect(() =>
    tasks.add(
      impressionTask({
        store: () => store,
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
 * deployment ends up with dossiers nobody looks at.
 */
function memoryRootOf(core: Super110, configured: string): string {
  const trimmed = configured.trim()
  if (trimmed !== '') return resolve(trimmed)
  return memoryStoreOf(core)?.root ?? join(core.stateDir, 'memory')
}

/** The memory tree, when this profile mounted the memory package. */
function memoryStoreOf(core: Super110): MemoryStore | undefined {
  return (core as { memory?: MemoryStore }).memory
}