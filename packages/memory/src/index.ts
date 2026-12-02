/**
 * `@super110/memory` — what the bot remembers across sessions.
 *
 * The plan (`docs/memory-and-dreaming.md`) splits memory in two: this package
 * owns *storage, injection and recall*, and `@super110/dreaming` owns producing
 * memory offline. The split is a permission boundary, not a tidy-up: nothing in
 * the live conversation writes a durable claim. The model may append to
 * `inbox/` ({@link MemoryStore.appendInbox}) and read what already exists, and
 * that is the whole write surface. A rule that runs a group is therefore always
 * something a dreaming pass decided — with evidence attached — rather than
 * something a model asserted while it was busy.
 *
 * Every contribution lands on the *resident* agent's scope through
 * `ctx.super110.useSuperAgent` (§7 G1): the global tool layer is inherited by
 * every worker, and a worker recalling rules from other groups would be exactly
 * the cross-contamination §4.5–4.6 spends its effort preventing.
 *
 * The package is not disable-able (§7): turning dreaming off must lose only the
 * automatic production of memory, never the recall of what already exists.
 *
 * @module @super110/memory
 */

import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-system-prompt'
import Schema from '@deepseek-ai/schemastery'
import { claimSettingsSection, threadKey, type Orchestrator, type SettingsGroupClaim, type Super110 } from '@super110/core'
import { MemoryStore } from './store.ts'
import { recallTool } from './tool.ts'

export * from './frontmatter.ts'
export * from './store.ts'
export * from './tool.ts'

export const name = 'super110-memory'

/**
 * The core is the only dependency: it owns the state directory the tree lives in
 * and the resident session the contributions attach to. A profile without it
 * keeps this plugin dormant rather than half-started.
 */
export const inject = ['super110']

export interface Config {
  /** Root of the memory tree. Empty resolves to `<stateDir>/memory`. */
  root: string
}

export const Config: Schema<Config> = Schema.object({
  root: Schema.string()
    .description('记忆目录')
    .comment('留空用 <stateDir>/memory')
    .default(''),
})

declare module '@super110/core' {
  interface Super110 {
    /** The memory tree this package installed on the service. */
    readonly memory: MemoryStore
  }
}

/** Prompt context name; unique on the resident agent's scope. */
export const MEMORY_CONTEXT = 'super110:memory'

/**
 * Where the index sits among the runtime contexts.
 *
 * Just after the router's own identity and task sections, before the harness
 * description: who I am and what I am doing frames what I remember, and both
 * frame the facts about the environment.
 *
 * @param prompt - the scope's prompt registry, which owns the order table.
 * @returns the order to register with.
 */
export function memoryContextOrder(prompt: { getContextOrder(name: 'SUBAGENT_DELEGATION'): number }): number {
  return prompt.getContextOrder('SUBAGENT_DELEGATION') + 6
}

/**
 * How the rail lists this package's fields.
 *
 * `root` is the only knob, and it is the one a deployment is most likely to
 * change, so it gets the whole block rather than a trailing catch-all.
 */
const CONFIG_GROUPS: SettingsGroupClaim[] = [{ row: 'super110-memory', title: '存储', fields: ['root'] }]

export function apply(ctx: Context, config: Config): void {
  // One section per package, next to 核心: memory is a capability of the
  // deployment, not a platform adapter and not a view.
  claimSettingsSection(ctx, {
    id: 'memory',
    title: '记忆',
    order: 12,
    entries: ['super110-memory'],
    groups: CONFIG_GROUPS,
  })

  const core = ctx.super110
  if (typeof core.useBots === 'function') {
    ctx.effect(() => core.useBots((bot) => mountMemory(bot, bot.legacyState ? config.root : '')))
  } else {
    mountMemory(core, config.root)
  }
}

function mountMemory(core: Orchestrator | Super110, root: string): () => void {
  const store = new MemoryStore({ root: resolveRoot(root, core.stateDir) })

  // One value, two readers: a dreaming pass appends to the same inbox the live
  // session does, and neither needs its own copy of the layout rules.
  Object.defineProperty(core, 'memory', { value: store, configurable: true, enumerable: false })

  const stop = core.useSuperAgent((agentCtx) => {
    agentCtx.effect(() => agentCtx.tools.register(recallTool(store)))
    // A *context*, not a section: it is re-evaluated at every assembly, which is
    // how a topic written overnight shows up in the next reply without a
    // restart. §7 G3 notes there is no compaction-only hook yet; the index is
    // capped at 20 lines so per-step evaluation stays inside the prompt budget.
    agentCtx.effect(() =>
      agentCtx.systemPrompt.context({
        name: MEMORY_CONTEXT,
        order: memoryContextOrder(agentCtx.systemPrompt),
        // Index plus this conversation's hint in one block: both are re-read at
        // every assembly, and a hint with no matching topics contributes nothing.
        text: () => {
          const thread = core.currentThread
          const hint = thread === undefined ? '' : store.hint(threadKey(thread))
          return [store.index(), hint].filter((part) => part !== '').join('\n')
        },
      }),
    )
  })
  return () => {
    stop()
    Reflect.deleteProperty(core, 'memory')
  }
}

/**
 * Where the tree lives.
 *
 * An explicit root wins; empty means underneath the core state directory. The
 * directory is asked of the service rather than re-derived from DSH_HOME — two
 * answers to that question is how a deployment ends up with a memory tree
 * nobody reads.
 *
 * @param configured - the configured root, possibly empty.
 * @param stateDir - the core's resolved state directory.
 * @returns an absolute path.
 */
function resolveRoot(configured: string, stateDir: string): string {
  const trimmed = configured.trim()
  return trimmed === '' ? join(stateDir, 'memory') : resolve(trimmed)
}
