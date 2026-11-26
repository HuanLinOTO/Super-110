import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { SUPER_SESSION_ID, SuperSession } from '../src/agent/super-session.ts'

/** Local time, because the title is rendered in local time. */
const BORN_AT = new Date(2026, 10, 12, 12, 5, 0).getTime()

interface Harness {
  ctx: Context
  calls: string[]
  sections: { name: string; order: number; text: string }[]
  created: number
  resumed: number
  resumedIds: string[]
  createdIds: string[]
  routes: Record<string, unknown>[]
  disposed: number
  resumeBehaviour: () => Promise<never> | Promise<unknown>
  createBehaviour: (id?: string) => Promise<unknown>
  attached: string[]
  permissions: { session: unknown; preset: string }[]
  titles: { session: unknown; title: string }[]
  archived: string[]
}

/**
 * A fake context carrying only the five seams the resident session touches.
 * Everything is recorded, so a test asserts what the world saw rather than what
 * the class reports about itself.
 */
function harness(): Harness {
  const calls: string[] = []
  const sections: { name: string; order: number; text: string }[] = []
  const attached: string[] = []
  const permissions: { session: unknown; preset: string }[] = []
  const titles: { session: unknown; title: string }[] = []
  const archived: string[] = []
  const state = {
    created: 0,
    resumed: 0,
    disposed: 0,
    resumedIds: [] as string[],
    createdIds: [] as string[],
    routes: [] as Record<string, unknown>[],
  }
  // A fixed birth time: the title assertion is about the shape a reader sees,
  // not about what day the test happens to run.
  const handle = (id: string = SUPER_SESSION_ID) => ({
    agent: { session: { id, header: { createdAt: BORN_AT } } },
    dispose: async () => {
      state.disposed += 1
    },
  })

  const h: Harness = {
    calls,
    sections,
    attached,
    permissions,
    titles,
    archived,
    get created() {
      return state.created
    },
    get resumed() {
      return state.resumed
    },
    get resumedIds() {
      return state.resumedIds
    },
    get createdIds() {
      return state.createdIds
    },
    get routes() {
      return state.routes
    },
    get disposed() {
      return state.disposed
    },
    resumeBehaviour: async () => {
      throw new Error('no persisted session')
    },
    createBehaviour: async (id?: string) => handle(id),
    ctx: undefined as unknown as Context,
  }

  h.ctx = {
    workspaceRegistry: {
      get archivedSessionIds() {
        return archived
      },
      archiveSession: async (id: string) => {
        calls.push('archive')
        if (!archived.includes(id)) archived.push(id)
      },
      unarchiveSession: async (id: string) => {
        calls.push('unarchive')
        const at = archived.indexOf(id)
        if (at >= 0) archived.splice(at, 1)
      },
      create: async (path: string) => ({
        path,
        attachSession: async (id: string) => {
          attached.push(id)
          calls.push('attach')
        },
        detachSession: async () => {},
      }),
    },
    agents: {
      resume: async (options: { resumeSessionId: string; agentOptions?: Record<string, unknown>; setup?: (c: Context) => void }) => {
        state.resumed += 1
        if (options.agentOptions !== undefined) state.routes.push(options.agentOptions)
        state.resumedIds.push(options.resumeSessionId)
        calls.push('resume')
        await h.resumeBehaviour()
        options.setup?.(h.ctx)
        return handle()
      },
      create: async (options: { sessionId?: string; agentOptions?: Record<string, unknown>; setup?: (c: Context) => void }) => {
        state.created += 1
        if (options.agentOptions !== undefined) state.routes.push(options.agentOptions)
        calls.push('create')
        if (options.sessionId !== undefined) state.createdIds.push(options.sessionId)
        const value = await h.createBehaviour(options.sessionId)
        options.setup?.(h.ctx)
        return value
      },
    },
    permissionPresets: {
      set: (session: unknown, preset: string) => {
        permissions.push({ session, preset })
        calls.push('permission')
      },
    },
    sessionTitle: {
      rename: (session: unknown, title: string) => {
        titles.push({ session, title })
        calls.push('title')
      },
    },
    // The harness's default route. A fresh session has no log to remember one
    // in, so it has to be handed over at open time or the agent throws.
    get: (name: string) => name === 'agentDefaultModel'
      ? { currentSelection: () => ({ provider: 'newapi', model: 'GLM5.2N' }) }
      : undefined,
    systemPrompt: {
      getSectionOrder: () => 0,
      getContextOrder: () => 0,
      section: (section: { name: string; order: number; text: string }) => {
        sections.push(section)
      },
      context: () => () => {},
    },
  } as unknown as Context

  return h
}

function session(h: Harness, owners: string[] = []): SuperSession {
  return new SuperSession({
    ctx: h.ctx,
    // A fresh directory per session: the id lives in a file there, and a shared
    // path would let one test's reset decide the next test's starting id.
    stateDir: mkdtempSync(join(tmpdir(), 'super110-session-')),
    llmProvider: 'newapi',
    llmModel: 'GLM5.2N',
    reasoningEffort: 'off',
    maxTokens: 32_768,
    owners,
    permissionPreset: 'workspace-write',
  })
}

/** The error the session backend throws while another writer holds the lease. */
function leaseConflict(): Error {
  const error = new Error('session "x" is already owned by an active write handle')
  error.name = 'SessionAlreadyOwnedError'
  return error
}

describe('SuperSession', () => {
  it('falls back to creating a session the first time, because nothing is persisted yet', async () => {
    const h = harness()
    await session(h).ensure()
    expect(h.resumed).toBe(1)
    expect(h.created).toBe(1)
    expect(h.resumedIds).toEqual([SUPER_SESSION_ID])
  })

  it('unarchives the resident session before waking it, because an archived session turns every message into a silent no-op', async () => {
    const h = harness()
    h.archived.push(SUPER_SESSION_ID)
    await session(h).ensure()
    expect(h.archived).toEqual([])
    expect(h.calls).toContain('unarchive')
  })

  it('leaves an unarchived registry alone, so a normal wake touches no workspace state', async () => {
    const h = harness()
    await session(h).ensure()
    expect(h.calls).not.toContain('unarchive')
  })

  it('resumes the persisted session instead of recreating it, which is what keeps the shared context', async () => {
    const h = harness()
    let resolved = false
    h.resumeBehaviour = async () => {
      resolved = true
      return {}
    }
    await session(h).ensure()
    expect(resolved).toBe(true)
    expect(h.resumed).toBe(1)
    expect(h.created).toBe(0)
  })

  it('opens once no matter how many callers race at startup', async () => {
    const h = harness()
    const s = session(h)
    await Promise.all([s.ensure(), s.ensure(), s.ensure()])
    expect(h.resumed).toBe(1)
    expect(h.created).toBe(1)
  })

  it('waits out a write lease another holder is still releasing, because a busy lease is a window and not a verdict', async () => {
    const h = harness()
    let attempts = 0
    h.resumeBehaviour = async () => {
      attempts += 1
      if (attempts === 1) throw leaseConflict()
      return {}
    }
    vi.useFakeTimers()
    try {
      const opening = session(h).ensure()
      await vi.advanceTimersByTimeAsync(1_000)
      await opening
    } finally {
      vi.useRealTimers()
    }
    expect(h.resumed).toBe(2)
    // The point of retrying: a lease conflict is not "the log is missing", so it
    // must never reach create and end up as a second, unrelated failure.
    expect(h.created).toBe(0)
  })

  it('names the other process when the lease never clears, instead of blaming the session id', async () => {
    const h = harness()
    h.resumeBehaviour = async () => {
      throw leaseConflict()
    }
    vi.useFakeTimers()
    let error: unknown
    try {
      const opening = session(h).ensure().catch((failure: unknown) => {
        error = failure
      })
      await vi.advanceTimersByTimeAsync(5_000)
      await opening
    } finally {
      vi.useRealTimers()
    }
    expect(String(error)).toContain('another Super-110 process')
    expect(h.created).toBe(0)
  })

  it('shows the session in the WebUI: attached, permissioned and titled', async () => {
    const h = harness()
    await session(h).ensure()
    expect(h.attached).toEqual([SUPER_SESSION_ID])
    expect(h.permissions[0]?.preset).toBe('workspace-write')
    // The date is the session's own birth, not today: a resident session is
    // resumed for weeks, and a title that follows the clock would relabel the
    // same history every boot.
    expect(h.titles[0]?.title).toBe('[Super] 2026-11-12 12:05')
  })

  it('installs the five prompt sections in order, and the owner section only when configured', async () => {
    const withOwner = harness()
    await session(withOwner, ['3509949348']).ensure()
    expect(withOwner.sections.map((s) => s.name)).toEqual([
      'deployment:persona-prefix',
      'super110:sensitive',
      'super110:send-rules',
      'super110:identity',
      'super110:owner',
    ])
    expect(withOwner.sections[4]?.text).toContain('3509949348')
    // Orders are strictly increasing so the registry cannot interleave them.
    const orders = withOwner.sections.map((s) => s.order)
    expect([...orders].sort((a, b) => a - b)).toEqual(orders)

    const withoutOwner = harness()
    await session(withoutOwner, []).ensure()
    expect(withoutOwner.sections.map((s) => s.name)).toEqual([
      'deployment:persona-prefix',
      'super110:sensitive',
      'super110:send-rules',
      'super110:identity',
    ])
  })

  it('hands the default route to every session it opens', async () => {
    const h = harness()
    await session(h).ensure()
    // Omitting provider/model only works for a *resumed* session, which
    // remembers the selection from its log. A fresh one has nothing to
    // remember it in and the agent refuses to run.
    expect(h.routes[0]).toMatchObject({ provider: 'newapi', model: 'GLM5.2N' })
  })

  it('forgets the conversation by retiring the session and starting a fresh id', async () => {
    const h = harness()
    const s = session(h)
    await s.ensure()
    const before = String(s.sessionId)
    const after = String(await s.reset())
    expect(after).not.toBe(before)
    // DSH has no delete, and faking one by removing files would leave a running
    // agent holding a log nobody can read. Archiving is the honest move.
    expect(h.archived).toEqual([before])
    expect(h.disposed).toBe(1)
    expect(String(s.sessionId)).toBe(after)
  })

  it('opens the next conversation under the new id', async () => {
    const h = harness()
    const s = session(h)
    await s.ensure()
    await s.reset()
    await s.ensure()
    expect(h.createdIds.at(-1)).toBe(String(s.sessionId))
    expect(h.createdIds[0]).not.toBe(String(s.sessionId))
  })

  it('reinstalls a hook registered on a live session after a reset, until it is withdrawn', async () => {
    const h = harness()
    const s = session(h)
    await s.ensure()
    let installs = 0
    const stop = s.useAgent(() => {
      installs += 1
    })
    expect(installs).toBe(1)
    await s.reset()
    await s.ensure()
    expect(installs).toBe(2)
    stop()
    await s.reset()
    await s.ensure()
    expect(installs).toBe(2)
  })

  it('hands callers the same live session afterwards', async () => {
    const h = harness()
    const s = session(h)
    const first = await s.ensure()
    const second = await s.ensure()
    expect(second).toBe(first)
    expect(s.peek()).toBe(first.agent)
  })

  it('surfaces a create failure and retries on the next call', async () => {
    const h = harness()
    const s = session(h)
    let attempts = 0
    h.createBehaviour = async () => {
      attempts += 1
      if (attempts === 1) throw new Error('workspace unavailable')
      return { agent: { session: { header: { createdAt: BORN_AT } } }, dispose: async () => {} }
    }
    await expect(s.ensure()).rejects.toThrow(/workspace unavailable/)
    await expect(s.ensure()).resolves.toBeDefined()
    expect(s.peek()).toBeDefined()
  })

  it('disposes the handle and forgets it, so a later ensure opens a fresh session', async () => {
    const h = harness()
    const s = session(h)
    await s.ensure()
    await s.dispose()
    expect(h.disposed).toBe(1)
    expect(s.peek()).toBeUndefined()
    await s.ensure()
    expect(h.resumed).toBe(2)
  })

  it('disposes idempotently, because unload order is not ours to control', async () => {
    const h = harness()
    const s = session(h)
    await s.ensure()
    await Promise.all([s.dispose(), s.dispose()])
    expect(h.disposed).toBe(1)
  })

  it('disposing before any ensure is a no-op rather than an error', async () => {
    const h = harness()
    await expect(session(h).dispose()).resolves.toBeUndefined()
    expect(h.disposed).toBe(0)
  })

  it('accepts a workspace that already holds the session', async () => {
    const h = harness()
    ;(h.ctx as unknown as { workspaceRegistry: { create: unknown } }).workspaceRegistry.create = async (path: string) => ({
      path,
      attachSession: async () => {
        throw new Error('already attached')
      },
      detachSession: async () => {},
    })
    await expect(session(h).ensure()).resolves.toBeDefined()
    expect(h.titles[0]?.title).toBe('[Super] 2026-11-12 12:05')
  })

  it('never reports itself ready before the session really exists', async () => {
    const h = harness()
    const s = session(h)
    expect(s.peek()).toBeUndefined()
    const spy = vi.fn()
    await s.ensure().then(spy)
    expect(spy).toHaveBeenCalledOnce()
  })
})
