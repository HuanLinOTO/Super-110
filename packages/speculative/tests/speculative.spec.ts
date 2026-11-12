import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Trigger } from '@super110/core'
import { apply, type Config } from '../src/index.ts'
import { AmbientWindows, dueReason, type AmbientLine } from '../src/window.ts'
import { renderNotice, renderSpeculationTask, verdictOf } from '../src/task.ts'

const T0 = 1_700_000_000_000
const policy = { minMessages: 3, windowMs: 600_000 }

function line(text: string, at = T0): AmbientLine {
  return { sender: '某甲(10001)', text, at }
}

function trigger(text: string, overrides: Partial<Trigger> = {}): Trigger {
  return {
    id: 'onebot/default/' + text,
    receivedAt: T0,
    thread: { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' },
    sender: { id: '10001', name: '某甲' },
    text,
    attachments: [],
    addressed: false,
    origin: 'person',
    ...overrides,
  }
}

function config(overrides: Partial<Config> = {}): Config {
  return {
    minMessages: 3,
    windowMs: 600_000,
    cooldownMs: 0,
    hourlyBudget: 10,
    maxWindowChars: 2_000,
    ...overrides,
  }
}

describe('AmbientWindows', () => {
  it('drops lines older than the window instead of remembering them forever', () => {
    const windows = new AmbientWindows()
    windows.add('k', line('很久以前'), T0, policy)
    const kept = windows.add('k', line('刚刚'), T0 + 700_000, policy)
    expect(kept.map((entry) => entry.text)).toEqual(['刚刚'])
  })

  it('keeps conversations apart', () => {
    const windows = new AmbientWindows()
    windows.add('a', line('甲'), T0, policy)
    expect(windows.peek('b', T0, policy)).toEqual([])
  })
})

describe('dueReason', () => {
  it('says nothing about a conversation that is merely chatty', () => {
    const lines = [line('早'), line('哈哈哈'), line('吃饭了吗')]
    expect(dueReason(lines, policy)).toBeUndefined()
  })

  it('says nothing until there are enough lines', () => {
    expect(dueReason([line('为什么白屏了')], policy)).toBeUndefined()
  })

  // The cheap filter: keeps a chatty group from buying a worker every few
  // messages, and lets the worker — which can read the whole window — decide
  // whether the problem is real.
  it('picks a conversation that is about a problem', () => {
    const lines = [line('在吗'), line('这个页面白屏了'), line('我也遇到了')]
    expect(dueReason(lines, policy)).toContain('白屏')
  })
})

describe('renderSpeculationTask', () => {
  it('states the exit first, because most runs should take it', () => {
    const task = renderSpeculationTask({ where: '群 1', lines: [line('白屏了')], maxChars: 1_000 })
    expect(task).toContain('不值得说')
    expect(task).toContain('值得说')
    expect(task).toContain('某甲(10001)：白屏了')
  })

  it('stops adding conversation once the budget is spent', () => {
    const lines = [line('一'.repeat(50)), line('二'.repeat(50))]
    const task = renderSpeculationTask({ where: '群 1', lines, maxChars: 80 })
    expect(task).toContain('一')
    expect(task).not.toContain('二')
  })
})

describe('verdictOf', () => {
  it('reads a run that concluded nothing as nothing', () => {
    expect(verdictOf('不值得说').worth).toBe(false)
  })

  it('reads a finding, and keeps the lines under it', () => {
    const verdict = verdictOf('值得说\n问题是缓存没失效\n清一下就好')
    expect(verdict.worth).toBe(true)
    expect(verdict.text).toContain('缓存没失效')
    expect(verdict.text).not.toContain('值得说')
  })

  it('refuses a "worth saying" with nothing under it', () => {
    expect(verdictOf('值得说').worth).toBe(false)
  })
})

describe('apply', () => {
  interface Harness {
    readonly ctx: Context
    readonly spawned: { label: string; task: string }[]
    readonly notices: string[]
    readonly emit: (trigger: Trigger, outcome: string) => void
    readonly settle: (output: string) => void
  }

  function harness(overrides: Partial<Config> = {}): Harness {
    const spawned: { label: string; task: string }[] = []
    const notices: string[] = []
    let observer: ((trigger: Trigger, outcome: string) => void) | undefined
    let resolveRun: ((value: { ok: boolean; output: string }) => void) | undefined

    const core = {
      observe: (handler: (trigger: Trigger, outcome: string) => void) => {
        observer = handler
        return () => {
          observer = undefined
        }
      },
      spawnDetached: (job: { label: string; task: string }) => {
        spawned.push(job)
        return new Promise<{ ok: boolean; output: string }>((resolve) => {
          resolveRun = resolve
        })
      },
      notify: (text: string) => {
        notices.push(text)
      },
    }

    const ctx = {
      super110: core,
      // The settings slot resolves lazily through `inject`; a test that never
      // provides the slot service simply never gets a card.
      inject: () => () => undefined,
      effect: (fn: () => unknown) => {
        fn()
        return () => undefined
      },
    } as unknown as Context

    apply(ctx, config(overrides))

    return {
      ctx,
      spawned,
      notices,
      emit: (value, outcome) => observer?.(value, outcome),
      settle: (output) => resolveRun?.({ ok: true, output }),
    }
  }

  const CHATTER = ['在吗', '这个页面白屏了', '我也遇到了']

  it('spends one worker on a conversation nobody addressed the bot in', async () => {
    const h = harness()
    for (const text of CHATTER) h.emit(trigger(text), 'dropped-ambient')
    expect(h.spawned).toHaveLength(1)
    expect(h.spawned[0]?.task).toContain('白屏')
  })

  it('tells nobody when the worker finds nothing', async () => {
    const h = harness()
    for (const text of CHATTER) h.emit(trigger(text), 'dropped-ambient')
    h.settle('不值得说')
    await Promise.resolve()
    await Promise.resolve()
    expect(h.notices).toEqual([])
  })

  it('tells Super when there is something worth saying', async () => {
    const h = harness()
    for (const text of CHATTER) h.emit(trigger(text), 'dropped-ambient')
    h.settle('值得说\n缓存没失效，清一下就好')
    await Promise.resolve()
    await Promise.resolve()
    expect(h.notices).toHaveLength(1)
    expect(h.notices[0]).toContain('缓存没失效')
  })

  // Guessing on top of a message somebody already got answered would be a
  // second voice in the same conversation.
  it('ignores everything the gate woke for', () => {
    const h = harness()
    for (const text of CHATTER) h.emit(trigger(text), 'woken')
    expect(h.spawned).toEqual([])
  })

  it('stays inside its hourly budget', () => {
    const h = harness({ hourlyBudget: 1 })
    for (const text of CHATTER) h.emit(trigger(text), 'dropped-ambient')
    // A second conversation, which would otherwise qualify on its own.
    for (const text of CHATTER) {
      h.emit(trigger(text, { thread: { ...trigger(text).thread, channelId: '999' } }), 'dropped-ambient')
    }
    expect(h.spawned).toHaveLength(1)
  })
})

describe('renderNotice', () => {
  it('reads as a colleague aside, not as a ticket', () => {
    const text = renderNotice({ where: '群 1', trigger: '有人在说「白屏」', finding: '缓存没失效' })
    expect(text).toContain('群 1')
    expect(text).toContain('缓存没失效')
    expect(text).toContain('没人等你')
  })
})
