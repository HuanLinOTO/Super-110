import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { inject, MEMORY_CONTEXT, apply, Config } from '../src/index.ts'

interface Recorded {
  readonly tools: { name: string; execute: (args: { query: string; thread?: string }) => Promise<unknown> }[]
  readonly contexts: { name: string; order: number; text: () => string }[]
}

interface Harness {
  readonly ctx: Context
  readonly dir: string
  readonly recorded: Recorded
  /** Run the hook the plugin left on the resident session. */
  readonly openAgent: () => void
  readonly cleanup: () => void
}

function harness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), 'memory-plugin-'))
  const recorded: Recorded = { tools: [], contexts: [] }
  const hooks: ((agentCtx: Context) => void)[] = []

  const agentCtx = {
    effect: (fn: () => unknown) => {
      fn()
      return () => undefined
    },
    tools: {
      register: (definition: never) => {
        recorded.tools.push(definition)
        return () => undefined
      },
    },
    systemPrompt: {
      context: (entry: never) => {
        recorded.contexts.push(entry)
        return () => undefined
      },
      getContextOrder: (name: string) => (name === 'SUBAGENT_DELEGATION' ? 120 : 0),
    },
  } as unknown as Context

  const core = {
    stateDir: dir,
    useSuperAgent: (hook: (ctx: Context) => void) => {
      hooks.push(hook)
      return () => undefined
    },
  }
  // The settings slot is reached through `ctx.inject`; this harness has no
  // panel, so the callback runs with a scope whose `get` finds nothing and the
  // section registry simply never registers. That is the documented outcome for
  // a headless deployment, not a failure.
  const ctx = {
    super110: core,
    inject: (_names: string[], callback: (scope: unknown) => void) => callback(ctx),
    get: () => undefined,
  } as unknown as Context
  const config = Config({}) as unknown as { root: string }
  // An explicit root keeps the test off the deployment's DSH_HOME.
  apply(ctx, { root: join(dir, 'memory') })

  return {
    ctx,
    dir: join(dir, 'memory'),
    recorded,
    openAgent: () => {
      for (const hook of hooks) hook(agentCtx)
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

describe('memory plugin', () => {
  it('declares the core as its activation condition', () => {
    expect(inject).toEqual(['super110'])
  })

  it('exposes the tree on the service', () => {
    const h = harness()
    const memory = (h.ctx.super110 as unknown as { memory: { index(): string; recall(q: string): unknown[]; hint(t: string): string; appendInbox(l: string): void } }).memory
    expect(typeof memory.index).toBe('function')
    expect(typeof memory.recall).toBe('function')
    expect(typeof memory.hint).toBe('function')
    expect(typeof memory.appendInbox).toBe('function')
    expect(existsSync(h.dir)).toBe(true)
    h.cleanup()
  })

  it('registers recall and the index on the resident agent, not globally', () => {
    const h = harness()
    h.openAgent()
    expect(h.recorded.tools.map((tool) => tool.name)).toEqual(['super110_recall'])
    expect(h.recorded.contexts.map((entry) => entry.name)).toEqual([MEMORY_CONTEXT])
    h.cleanup()
  })

  it('puts the index after the identity contexts', () => {
    const h = harness()
    h.openAgent()
    const [context] = h.recorded.contexts
    expect(context?.order).toBe(126)
    h.cleanup()
  })

  it('injects nothing while the tree has no index, and the real names once it does', () => {
    const h = harness()
    h.openAgent()
    const [context] = h.recorded.contexts
    expect(context?.text()).toBe('')
    writeFileSync(join(h.dir, 'MEMORY.md'), '- 功能不工作时先分层定位 → topics/triage-layers.md\n', 'utf8')
    expect(context?.text()).toContain('功能不工作时先分层定位')
    h.cleanup()
  })

  it('answers a recall against the tree on disk', async () => {
    const h = harness()
    h.openAgent()
    writeFileSync(
      join(h.dir, 'topics', 'triage.md'),
      ['---', 'topic: 功能不工作时先分层定位', 'status: active', '---', '', '先分层验证再动代码。'].join('\n'),
      'utf8',
    )
    const [tool] = h.recorded.tools
    const result = (await tool?.execute({ query: '功能不工作' })) as { ok: boolean; hits: { topic: string; body?: string }[] }
    expect(result.ok).toBe(true)
    expect(result.hits[0]?.topic).toBe('功能不工作时先分层定位')
    expect(result.hits[0]?.body).toBe('先分层验证再动代码。')
    h.cleanup()
  })

  it('says so when nothing matches', async () => {
    const h = harness()
    h.openAgent()
    const [tool] = h.recorded.tools
    const result = (await tool?.execute({ query: '完全不存在的主题' })) as { ok: boolean; hits: unknown[]; message: string }
    expect(result.ok).toBe(true)
    expect(result.hits).toEqual([])
    expect(result.message).toContain('没有相关条目')
    const empty = (await tool?.execute({ query: '  ' })) as { ok: boolean; reason: string }
    expect(empty.ok).toBe(false)
    expect(empty.reason).toBe('empty-query')
    h.cleanup()
  })
})
