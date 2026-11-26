import { describe, expect, it } from 'vitest'
import { reportTool } from '../src/tools/report.ts'
import type { WorkerReportInput } from '../src/tools/report.ts'

/** A sink that records instead of touching a board. */
function harness(
  outcome: { ok: true; ticketId: string; kind: 'progress' | 'blocked' } | { ok: false; reason: 'no-ticket' } = {
    ok: true,
    ticketId: 'tk-1',
    kind: 'progress',
  },
) {
  const seen: WorkerReportInput[] = []
  const tool = reportTool({
    reportFromWorker(input) {
      seen.push(input)
      return outcome
    },
  })
  return { tool, seen }
}

/** The executor hands the calling agent in; a tool that ignores it cannot resolve a ticket. */
const exec = { agent: { id: 'worker-7' }, signal: new AbortController().signal } as never

describe('super110_report', () => {
  it('reports as the agent that called it, not as whoever is reading', async () => {
    const h = harness()
    const result = await h.tool.execute({ text: '卡在 CI 上了' }, exec)
    expect(h.seen).toEqual([{ sessionId: 'worker-7', text: '卡在 CI 上了', milestone: 'progress' }])
    expect(result['ok']).toBe(true)
  })

  it('passes the milestone the worker named, progress when it named none', async () => {
    const h = harness()
    await h.tool.execute({ text: 'https://github.com/o/r/pull/9', milestone: 'pr_opened' }, exec)
    await h.tool.execute({ text: '要删库还是重建', milestone: 'decision' }, exec)
    await h.tool.execute({ text: '在跑' }, exec)
    expect(h.seen.map(({ milestone }) => milestone)).toEqual(['pr_opened', 'decision', 'progress'])
  })

  it('says so when no ticket claims this session', async () => {
    const h = harness({ ok: false, reason: 'no-ticket' })
    const result = await h.tool.execute({ text: '在跑' }, exec)
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('no-ticket')
  })

  it('refuses an empty line instead of filing one', async () => {
    const h = harness()
    const result = await h.tool.execute({ text: '   ' }, exec)
    expect(result['ok']).toBe(false)
    expect(h.seen).toEqual([])
  })
})
