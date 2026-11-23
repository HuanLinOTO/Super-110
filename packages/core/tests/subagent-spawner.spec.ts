import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { SubagentSpawner } from '../src/dispatch/subagent-spawner.ts'
import type { WorkerJob } from '../src/dispatch/spawner.ts'

interface ActivationSpec {
  provider?: string
  label?: string
  delivery?: string
  signal?: AbortSignal
  request?: { cwd?: string; agentPreset?: string; prompt?: unknown; parent?: unknown }
}

function makeSpawner(options: { stateDir: string; parent?: boolean }) {
  const captured: ActivationSpec[] = []
  const ctx = {
    subagents: {
      startActivation: async (spec: ActivationSpec) => {
        captured.push(spec)
        return {
          childId: 'worker-1',
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
          dispose: async () => {},
        }
      },
    },
  } as unknown as Context

  const instance = new SubagentSpawner({
    ctx,
    parent: () => (options.parent === false ? undefined : ({ id: 'super' } as never)),
    agentPreset: 'super110-worker',
    cwd: () => join(options.stateDir, 'workspace'),
  })
  return { instance, captured }
}

function job(overrides: Partial<WorkerJob> = {}): WorkerJob {
  return {
    ticketId: 'tk-1',
    goal: '查清楚白屏原因',
    task: '自包含的任务书',
    signal: new AbortController().signal,
    ...overrides,
  }
}

describe('SubagentSpawner', () => {
  it('creates the worker cwd before announcing the activation', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-work-'))
    try {
      const h = makeSpawner({ stateDir })
      const expected = join(stateDir, 'workspace')
      // The bug this covers: the first dispatch of a deployment failed with
      // ENOENT on the work directory because nothing created it.
      await h.instance.spawn(job())
      expect(statSync(expected).isDirectory()).toBe(true)
      expect(h.captured[0]?.request?.cwd).toBe(expected)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('gives two tickets the same directory, so a repository is fetched once', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-work-'))
    try {
      const h = makeSpawner({ stateDir })
      await h.instance.spawn(job({ ticketId: 'tk-1' }))
      await h.instance.spawn(job({ ticketId: 'tk-2' }))
      expect(h.captured[1]?.request?.cwd).toBe(h.captured[0]?.request?.cwd)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('spawns with an independent preset and the ticket signal', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-work-'))
    try {
      const h = makeSpawner({ stateDir })
      const controller = new AbortController()
      await h.instance.spawn(job({ signal: controller.signal }))
      const spec = h.captured[0]
      expect(spec?.provider).toBe('spawn')
      expect(spec?.request?.agentPreset).toBe('super110-worker')
      // caller keeps the outcome on the ticket instead of the Super inbox.
      expect(spec?.delivery).toBe('caller')
      expect(spec?.signal).toBe(controller.signal)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('refuses to spawn without a resident session, instead of a phantom worker', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-work-'))
    try {
      const h = makeSpawner({ stateDir, parent: false })
      await expect(h.instance.spawn(job())).rejects.toThrow('resident session is not open')
      expect(h.captured).toHaveLength(0)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('parents a Bot ticket under that Bot Super, and opens it first', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-work-'))
    try {
      const captured: ActivationSpec[] = []
      const ctx = {
        subagents: {
          startActivation: async (spec: ActivationSpec) => {
            captured.push(spec)
            return {
              childId: 'worker-bot',
              result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
              dispose: async () => {},
            }
          },
          sendMessage: async (parent: unknown, sessionId: string) => {
            captured.push({ request: { parent }, label: sessionId } as unknown as ActivationSpec)
          },
        },
      } as unknown as Context
      const bot = '00000000-0000-4000-8000-000000000001'
      const opened: (string | undefined)[] = []
      const instance = new SubagentSpawner({
        ctx,
        parent: (botId) => ({ id: botId ?? 'resident' } as never),
        // A Bot's Super is opened on demand, so the spawner has to ask before it
        // looks for a parent — otherwise the first worker of a Bot finds none.
        prepare: async (botId) => {
          opened.push(botId)
        },
        agentPreset: 'super110-worker',
        cwd: () => join(stateDir, 'workspace'),
      })
      await instance.spawn(job({ external: { botId: bot, persona: '', sessionId: '00000000-0000-4000-8000-0000000000fe' } }))
      expect(captured[0]?.request?.parent).toEqual({ id: bot })
      await instance.send('worker-bot', 'next', new AbortController().signal)
      // The follow-up goes to the same Bot's Super, not to whoever is resident.
      expect(captured[1]?.request?.parent).toEqual({ id: bot })
      expect(opened).toEqual([bot, bot])
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('flattens the settled output into the text a person will read', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-work-'))
    try {
      const h = makeSpawner({ stateDir })
      const handle = await h.instance.spawn(job())
      const result = await handle.result
      expect(result.stopReason).toBe('completed')
      expect(result.output).toBe('done')
      expect(handle.sessionId).toBe('worker-1')
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})
