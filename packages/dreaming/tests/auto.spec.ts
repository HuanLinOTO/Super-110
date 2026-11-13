import { afterEach, describe, expect, it, vi } from 'vitest'
import { autoDreamDue, startAutoDream, type DreamResult, type MemoryState, type DreamRunner } from '../src/index.ts'

const NOW = new Date(2026, 10, 14, 1, 0, 0).getTime()
const DAY = 86_400_000

function state(over: Partial<MemoryState> = {}): MemoryState {
  return { inboxLines: 0, topics: 0, dueReasons: [], ...over }
}

/** A fake engine that records what it was asked to do. */
function fakeEngine(initial: MemoryState): DreamRunner & { runs: number; state: MemoryState } {
  const engine = {
    runs: 0,
    state: initial,
    inspect: (): MemoryState => engine.state,
    run: async (): Promise<DreamResult> => {
      engine.runs += 1
      // Landing a dream closes the night: that is what the real engine does by
      // writing the marker, and it is the whole reason an hourly clock is safe.
      engine.state = { ...engine.state, lastSuccessAt: NOW }
      return { ran: true, candidates: '', wrote: true }
    },
  }
  return engine
}

afterEach(() => {
  vi.useRealTimers()
})

describe('autoDreamDue', () => {
  it('stays quiet when nothing is due', () => {
    expect(autoDreamDue(state(), NOW)).toBe(false)
  })

  it('dreams on a night that has not dreamed yet', () => {
    expect(autoDreamDue(state({ dueReasons: ['6 张失败的票据'] }), NOW)).toBe(true)
    expect(autoDreamDue(state({ dueReasons: ['还没做过梦'] }), NOW)).toBe(true)
  })

  it('closes the night once it has dreamed', () => {
    // The failed tickets stay in the lookback window for days, so the signal is
    // still true an hour later. Without this gate the clock would dream over
    // the same six tickets twenty-four times.
    expect(autoDreamDue(state({ dueReasons: ['6 张失败的票据'], lastSuccessAt: NOW - 3_600_000 }), NOW)).toBe(false)
  })

  it('opens again the next day', () => {
    expect(autoDreamDue(state({ dueReasons: ['6 张失败的票据'], lastSuccessAt: NOW - DAY }), NOW)).toBe(true)
  })
})

describe('startAutoDream', () => {
  it('waits for boot to settle before the first check', async () => {
    vi.useFakeTimers()
    const engine = fakeEngine(state({ dueReasons: ['6 张失败的票据'] }))
    const stop = startAutoDream(engine, 60, () => NOW, () => {})
    expect(engine.runs).toBe(0)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(engine.runs).toBe(0)
    await vi.advanceTimersByTimeAsync(31_000)
    expect(engine.runs).toBe(1)
    stop()
  })

  it('runs once a night however many ticks pass', async () => {
    vi.useFakeTimers()
    const engine = fakeEngine(state({ dueReasons: ['6 张失败的票据'] }))
    const stop = startAutoDream(engine, 60, () => NOW, () => {})
    await vi.advanceTimersByTimeAsync(4 * 3_600_000)
    expect(engine.runs).toBe(1)
    stop()
  })

  it('says why it dreamed, so the log explains the tokens', async () => {
    vi.useFakeTimers()
    const engine = fakeEngine(state({ dueReasons: ['6 张失败的票据', '还没做过梦'] }))
    const lines: string[] = []
    const stop = startAutoDream(engine, 60, () => NOW, (line) => lines.push(line))
    await vi.advanceTimersByTimeAsync(61_000)
    expect(lines.join('\n')).toContain('6 张失败的票据')
    expect(lines.join('\n')).toContain('梦做完了')
    stop()
  })

  it('keeps the clock alive when a dream throws', async () => {
    vi.useFakeTimers()
    let attempts = 0
    const engine = fakeEngine(state({ dueReasons: ['还没做过梦'] }))
    engine.run = async (): Promise<DreamResult> => {
      attempts += 1
      if (attempts === 1) throw new Error('provider 401')
      return { ran: true, candidates: '', wrote: true }
    }
    const lines: string[] = []
    const stop = startAutoDream(engine, 60, () => NOW, (line) => lines.push(line))
    await vi.advanceTimersByTimeAsync(61_000)
    expect(lines.join('\n')).toContain('provider 401')
    // Nothing was closed by the failure, so the next tick tries again.
    await vi.advanceTimersByTimeAsync(60 * 60_000)
    expect(attempts).toBe(2)
    stop()
  })

  it('stops ticking once disposed', async () => {
    vi.useFakeTimers()
    const engine = fakeEngine(state({ dueReasons: ['还没做过梦'] }))
    const stop = startAutoDream(engine, 60, () => NOW, () => {})
    stop()
    await vi.advanceTimersByTimeAsync(10 * 3_600_000)
    expect(engine.runs).toBe(0)
  })
})
