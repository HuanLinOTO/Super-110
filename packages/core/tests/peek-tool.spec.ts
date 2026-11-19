import { describe, expect, it } from 'vitest'
import { peekTool } from '../src/tools/peek.ts'
import type { WorkerPeekView } from '../src/service.ts'

const view: WorkerPeekView = {
  ticketId: 'tk-1',
  goal: '查清楚白屏原因',
  stage: 'working',
  running: true,
  quietMs: 4_000,
  latestReport: { kind: 'progress', text: '在读 bundle 入口', at: 1 },
  recent: ['tool/call: read src/main.ts', 'assistant: 入口在 build/serve.ts'],
}

describe('super110_peek', () => {
  it('passes the ticket id through and returns what the worker did', async () => {
    const tool = peekTool({ peek: async () => view })
    const result = await tool.execute({ ticket_id: 'tk-1' })
    expect(result['ok']).toBe(true)
    expect(result['recent']).toEqual(view.recent)
    expect(result['running']).toBe(true)
  })

  it('says a ticket does not exist instead of returning an empty list', async () => {
    const tool = peekTool({ peek: async () => undefined })
    const result = await tool.execute({ ticket_id: 'tk-9' })
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('not-found')
  })

  it('says when nobody can read the log, rather than claiming the worker is idle', async () => {
    const tool = peekTool({ peek: async () => ({ ...view, recent: [] }) })
    const result = await tool.execute({ ticket_id: 'tk-1' })
    expect(result['ok']).toBe(true)
    expect(result['recent']).toEqual([])
    expect(String(result['note'])).toContain('读不到')
  })
})
