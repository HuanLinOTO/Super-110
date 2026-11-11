import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { dreamTitle, runDreamSession, type DreamSessions } from '../src/index.ts'

interface Seen {
  readonly created: Record<string, unknown>[]
  readonly permissions: { session: unknown; preset: string }[]
  readonly prompts: string[]
  readonly titles: string[]
  disposed: number
}

/** A host whose only job is to record what it was handed. */
function fakeSessions(over: { whenIdle?: () => Promise<void> } = {}): { sessions: DreamSessions; seen: Seen } {
  const seen: Seen = { created: [], permissions: [], prompts: [], titles: [], disposed: 0 }
  const sessions: DreamSessions = {
    create: async (options) => {
      seen.created.push(options)
      return {
        agent: {
          session: { id: 'dream-session' },
          followup: (input) => {
            seen.prompts.push(input.content[0]?.text ?? '')
          },
          whenIdle: over.whenIdle ?? (async () => {}),
        },
        dispose: async () => {
          seen.disposed += 1
        },
      }
    },
  }
  return { sessions, seen }
}

const ROUTE = { provider: 'newapi', model: 'GLM5.2N' }

describe('runDreamSession', () => {
  it('gives the dream its own assembly and the deployment’s permission', async () => {
    const { sessions, seen } = fakeSessions()
    const stateDir = mkdtempSync(join(tmpdir(), 'dream-'))

    await runDreamSession(
      {
        sessions,
        permissionPresets: () => ({
          set: (session, preset) => {
            seen.permissions.push({ session, preset })
          },
        }),
        stateDir,
        agentPreset: 'super110-dreamer',
        permissionPreset: 'workspace-write',
        route: ROUTE,
      },
      { prompt: '做梦', maxTokens: 1000, model: '' },
    )

    const created = seen.created[0] as { meta?: unknown; agentOptions?: unknown }
    // Without a preset the session comes up on the deployment's default
    // assembly, which in a real profile carries no file reader at all: the first
    // live dream went looking for one and tried to fake it with a `gh` alias.
    expect(created.meta).toEqual({ cwd: stateDir, agentPreset: 'super110-dreamer' })
    expect(created.agentOptions).toEqual({ maxTokens: 1000, ...ROUTE })
    // A dream that cannot write its own candidates file has nothing to show.
    expect(seen.permissions).toEqual([{ session: { id: 'dream-session' }, preset: 'workspace-write' }])
    expect(seen.prompts).toEqual(['做梦'])
    expect(seen.disposed).toBe(1)
  })

  it('names the session after the moment it started', async () => {
    const { sessions, seen } = fakeSessions()

    await runDreamSession(
      {
        sessions,
        sessionTitle: () => ({
          rename: (_session, title) => {
            seen.titles.push(title)
          },
        }),
        stateDir: mkdtempSync(join(tmpdir(), 'dream-')),
        agentPreset: 'super110-dreamer',
        permissionPreset: '',
        route: ROUTE,
      },
      { prompt: '做梦', maxTokens: 10, model: '' },
    )

    // dsh would otherwise title it from the prompt, and every night reads the
    // same thing — a sidebar of identical rows.
    expect(seen.titles).toHaveLength(1)
    expect(seen.titles[0]).toMatch(/^\[Dreaming\] \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
  })

  it('runs the dream even when the title service refuses', async () => {
    const { sessions, seen } = fakeSessions()

    await runDreamSession(
      {
        sessions,
        sessionTitle: () => ({
          rename: () => {
            throw new Error('no such session')
          },
        }),
        stateDir: mkdtempSync(join(tmpdir(), 'dream-')),
        agentPreset: 'super110-dreamer',
        permissionPreset: '',
        route: ROUTE,
      },
      { prompt: '做梦', maxTokens: 10, model: '' },
    )

    // A label is not a precondition: losing it must not cost the night's work.
    expect(seen.prompts).toEqual(['做梦'])
    expect(seen.disposed).toBe(1)
  })

  it('lets a configured model win over the deployment route', async () => {
    const { sessions, seen } = fakeSessions()

    await runDreamSession(
      {
        sessions,
        stateDir: mkdtempSync(join(tmpdir(), 'dream-')),
        agentPreset: 'super110-dreamer',
        permissionPreset: '',
        route: ROUTE,
      },
      { prompt: '做梦', maxTokens: 10, model: 'cheap/fast' },
    )

    expect((seen.created[0] as { agentOptions?: unknown }).agentOptions).toEqual({
      maxTokens: 10,
      provider: 'cheap',
      model: 'fast',
    })
  })

  it('dreams without a permission service rather than failing on one', async () => {
    const { sessions, seen } = fakeSessions()

    await runDreamSession(
      {
        sessions,
        stateDir: mkdtempSync(join(tmpdir(), 'dream-')),
        agentPreset: 'super110-dreamer',
        permissionPreset: 'workspace-write',
        route: ROUTE,
      },
      { prompt: '做梦', maxTokens: 10, model: '' },
    )

    expect(seen.prompts).toEqual(['做梦'])
    expect(seen.disposed).toBe(1)
  })

  it('closes the session even when the agent throws', async () => {
    const { sessions, seen } = fakeSessions({
      whenIdle: async () => {
        throw new Error('boom')
      },
    })

    await expect(
      runDreamSession(
        {
          sessions,
          stateDir: mkdtempSync(join(tmpdir(), 'dream-')),
          agentPreset: 'super110-dreamer',
          permissionPreset: '',
          route: ROUTE,
        },
        { prompt: '做梦', maxTokens: 10, model: '' },
      ),
    ).rejects.toThrow('boom')
    // A leaked session would keep its workspace attached forever.
    expect(seen.disposed).toBe(1)
  })
})
