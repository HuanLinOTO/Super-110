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
  cwd?: string
  agentPreset?: string
  prompt?: unknown
}

function makeSpawner(options: { stateDir: string; parent?: boolean; pending?: boolean }) {
  const captured: ActivationSpec[] = []
  let disposeCalls = 0
  const ctx = {
    subagents: {
      startActivation: async (spec: ActivationSpec) => {
        captured.push(spec)
        return {
          childId: 'worker-1',
          result: options.pending === true
            ? new Promise(() => {})
            : Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: 'done' }] }),
          dispose: () => {
            disposeCalls += 1
            return Promise.resolve()
          },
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
  return { instance, captured, disposeCalls: () => disposeCalls }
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
      expect(h.captured[0]?.cwd).toBe(expected)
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
      expect(h.captured[1]?.cwd).toBe(h.captured[0]?.cwd)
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
      expect(spec?.agentPreset).toBe('super110-worker')
      // caller keeps the outcome on the ticket instead of the Super inbox.
      expect(spec?.delivery).toBe('caller')
      expect(spec?.signal).toBe(controller.signal)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('disposes a published activation when the ticket signal fires later', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-work-'))
    try {
      const h = makeSpawner({ stateDir, pending: true })
      const controller = new AbortController()
      await h.instance.spawn(job({ signal: controller.signal }))
      controller.abort()
      expect(h.disposeCalls()).toBe(1)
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
