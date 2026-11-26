import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { DRAFT_INTERVAL_MS, DraftPacer } from '../src/draft.ts'

beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

function pacer(settle: () => Promise<void> = async () => {}) {
  const sent: { body: string; at: number }[] = []
  const start = Date.now()
  const draft = new DraftPacer(async (body) => {
    sent.push({ body, at: Date.now() - start })
    await settle()
  })
  return { draft, sent }
}

it('sends the first preview at once and at most one per interval afterwards', async () => {
  const { draft, sent } = pacer()
  draft.push('A')
  await vi.advanceTimersByTimeAsync(0)
  for (let step = 1; step <= 30; step += 1) {
    draft.push('A'.repeat(step + 1))
    await vi.advanceTimersByTimeAsync(10)
  }
  await vi.advanceTimersByTimeAsync(DRAFT_INTERVAL_MS)
  expect(sent[0]).toEqual({ body: 'A', at: 0 })
  for (let index = 1; index < sent.length; index += 1) {
    expect(sent[index]!.at - sent[index - 1]!.at).toBeGreaterThanOrEqual(DRAFT_INTERVAL_MS)
  }
  expect(sent.length).toBeLessThanOrEqual(4)
})

it('flushes the last text within one interval after the final push', async () => {
  const { draft, sent } = pacer()
  draft.push('Hel')
  await vi.advanceTimersByTimeAsync(20)
  draft.push('Hello')
  draft.push('Hello there')
  await vi.advanceTimersByTimeAsync(DRAFT_INTERVAL_MS - 21)
  expect(sent.map(({ body }) => body)).toEqual(['Hel'])
  await vi.advanceTimersByTimeAsync(1)
  expect(sent).toEqual([{ body: 'Hel', at: 0 }, { body: 'Hello there', at: DRAFT_INTERVAL_MS }])
})

it('keeps one request in flight and sends the newest text after it settles', async () => {
  let release!: () => void
  const { draft, sent } = pacer(() => new Promise<void>((resolve) => { release = resolve }))
  draft.push('one')
  draft.push('one two')
  await vi.advanceTimersByTimeAsync(DRAFT_INTERVAL_MS * 3)
  expect(sent.map(({ body }) => body)).toEqual(['one'])
  draft.push('one two three')
  release()
  await vi.advanceTimersByTimeAsync(0)
  expect(sent.map(({ body }) => body)).toEqual(['one', 'one two three'])
})

it('drops unsent text once closed', async () => {
  const { draft, sent } = pacer()
  draft.push('first')
  draft.push('second')
  draft.close()
  draft.push('third')
  await vi.advanceTimersByTimeAsync(DRAFT_INTERVAL_MS * 2)
  expect(sent.map(({ body }) => body)).toEqual(['first'])
})
