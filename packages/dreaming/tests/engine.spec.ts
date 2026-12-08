import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DreamEngine, dreamPaths, dreamTitle, dueReasons, hasCandidates, localDate, type DreamHost } from '../src/index.ts'
import { CHANGE_HEADING, renderDreamPrompt } from '../src/prompt.ts'
import { topicsTask } from '../src/task.ts'
import type { RawEvent, TicketFact } from '../src/collect.ts'

const CONFIG = { idleDays: 3, lookbackDays: 3, maxEvents: 100, maxTokens: 1000, model: '' }
const NOW = Date.UTC(2026, 10, 11, 12, 0, 0)

function hostAt(stateDir: string, over: Partial<DreamHost> = {}): DreamHost & { prompts: string[] } {
  const prompts: string[] = []
  const host = {
    stateDirOf: () => stateDir,
    sessionIdOf: () => 'super110-super',
    ownersOf: () => ['onebot:10001'],
    botNameOf: () => '十一灵',
    events: async (): Promise<RawEvent[]> => [
      { seq: 1, at: NOW - 1000, type: 'user', text: 'sender="小明(10001)" 太长了' },
    ],
    tickets: (): TicketFact[] => [],
    runAgent: async ({ prompt }: { prompt: string }) => {
      prompts.push(prompt)
    },
    prompts,
    ...over,
  }
  return host as DreamHost & { prompts: string[] }
}

/**
 * An engine with the built-in task mounted, which is what a deployment gets.
 *
 * The engine no longer knows what a night does — that is the point of the task
 * seam — so a test that asserts the rule pipeline has to mount it the same way
 * `apply` does.
 */
function engine(host: DreamHost): DreamEngine {
  const dir = host.stateDirOf()
  return new DreamEngine(host, CONFIG, () => NOW, () => [
    topicsTask({
      store: () => host.memoryOf?.(),
      topicsDir: join(dir, 'memory', 'topics'),
      tombstonesPath: join(dir, 'memory', 'tombstones.md'),
      idleDays: CONFIG.idleDays,
    }),
  ])
}
describe('dueReasons', () => {
  it('says nothing when nothing is due', () => {
    expect(dueReasons({ inboxLines: 0, failedTickets: 0, daysSince: 1 }, 5, 3)).toEqual([])
  })

  it('says a bot that never dreamed has never dreamed', () => {
    // Infinity is how `run` spells "no marker yet", and it reached the page as
    // "距上次做梦 Infinity 天".
    expect(dueReasons({ inboxLines: 0, failedTickets: 0, daysSince: Number.POSITIVE_INFINITY }, 5, 3)).toEqual(['还没做过梦'])
  })

  it('names every reason that applies', () => {
    const reasons = dueReasons({ inboxLines: 9, failedTickets: 2, daysSince: 4 }, 5, 3)
    expect(reasons.length).toBe(3)
    expect(reasons.join(' ')).toContain('失败的票据')
  })
})

describe('dreamTitle', () => {
  it('puts the local date and minute into the one line a sidebar shows', () => {
    // Local time, not UTC: a person reads their own night, and two dreams an
    // hour apart in the same evening must not both say 15:24.
    expect(dreamTitle(new Date(2026, 10, 11, 23, 24, 55).getTime())).toBe('[Dreaming] 2026-11-11 23:24')
    expect(dreamTitle(new Date(2026, 0, 2, 5, 7, 0).getTime())).toBe('[Dreaming] 2026-01-02 05:07')
  })
})

describe('localDate', () => {
  it('formats the local calendar day', () => {
    expect(localDate(Date.UTC(2026, 10, 11, 12, 0, 0))).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})

describe('hasCandidates', () => {
  it('reads a "nothing this time" note as no candidates', () => {
    // The file is written either way, so "non-empty" is not the question the
    // page is asking — and 写出候选 above 「本轮无候选」 is the page contradicting
    // itself in two adjacent lines.
    expect(hasCandidates('本轮无变更\n')).toBe(false)
    expect(hasCandidates('')).toBe(false)
    expect(hasCandidates(CHANGE_HEADING + ' 1\n\n当 x 时，y。\n')).toBe(true)
    expect(hasCandidates(CHANGE_HEADING + ' 2\n')).toBe(true)
  })

  it('recognises the heading the prompt itself asks for', () => {
    // The two strings drifted once: the prompt was rewritten to 「## 变更」 while
    // this reader kept looking for 「## 候选」, so a dream that added two topics
    // came back saying it had written nothing. Read the exemplar out of the
    // prompt rather than trusting a copy of it here.
    const prompt = renderDreamPrompt({
      inputPath: '/tmp/input.md',
      outputPath: '/tmp/candidates.md',
      topicsDir: '/tmp/topics',
      tombstonesPath: '/tmp/tombstones.md',
      date: '2026-11-14',
      owners: ['onebot:10001'],
      botName: '十一灵',
    })
    const exemplar = prompt.split('\n').find((line) => line.startsWith(CHANGE_HEADING + ' '))
    expect(exemplar).toBeDefined()
    expect(hasCandidates(exemplar + '\n\naction: add\n')).toBe(true)
  })
})

describe('DreamEngine', () => {
  it('does nothing when the last dream was recent and nothing else is due', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-'))
    const paths = dreamPaths(dir, localDate(NOW))
    mkdirSync(join(paths.marker, '..'), { recursive: true })
    writeFileSync(paths.marker, String(NOW - 60 * 60 * 1000), 'utf8')
    const host = hostAt(dir)
    const result = await engine(host).run()
    expect(result.ran).toBe(false)
    expect(host.prompts).toEqual([])
  })

  it('treats a bot that has never dreamed as overdue', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-'))
    const host = hostAt(dir)
    const result = await engine(host).run()
    expect(result.ran).toBe(true)
  })

  it('runs when asked to, even without a signal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-'))
    const host = hostAt(dir)
    const result = await engine(host).run(true)
    expect(result.ran).toBe(true)
    expect(host.prompts.length).toBe(1)
    expect(result.events).toBe(1)
  })

  it('says the log could not be read instead of blaming a quiet week', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-'))
    const host = hostAt(dir, {
      events: async (): Promise<RawEvent[]> => [],
      logProblem: () => '读不到会话日志：这个部署没有 sessionQuery 服务',
    })
    const result = await engine(host).run(true)
    // A quiet week and a broken pipeline are different sentences; reporting both
    // as 「没有可读的东西」 hides the one that never fixes itself.
    expect(result.reason).toContain('sessionQuery')
  })

  it('refuses to dream over an empty window even when forced', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-'))
    // Zero events and zero tickets: a model handed this would invent a rule,
    // and nothing downstream could tell it from a rule it had evidence for.
    const host = hostAt(dir, { events: async (): Promise<RawEvent[]> => [] })
    const result = await engine(host).run(true)
    expect(result.ran).toBe(false)
    expect(result.reason).toContain('没有可读')
    expect(host.prompts).toEqual([])
    const paths = dreamPaths(dir, localDate(NOW))
    expect(() => readFileSync(paths.input, 'utf8')).toThrow()
  })

  it('writes the window before handing it over', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-'))
    const host = hostAt(dir)
    await engine(host).run(true)
    const paths = dreamPaths(dir, localDate(NOW))
    const rendered = readFileSync(paths.input, 'utf8')
    expect(rendered).toContain('[super110-super#1]')
    expect(host.prompts[0]).toContain(paths.input)
  })

  it('leaves no success marker when the dream produced nothing', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-'))
    const host = hostAt(dir)
    await engine(host).run(true)
    const paths = dreamPaths(dir, localDate(NOW))
    expect(() => readFileSync(paths.marker, 'utf8')).toThrow()
  })

  it('marks success and reads the candidates back', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-'))
    const paths = dreamPaths(dir, localDate(NOW))
    const host = hostAt(dir, {
      runAgent: async () => {
        mkdirSync(join(paths.output, '..'), { recursive: true })
        writeFileSync(paths.output, CHANGE_HEADING + ' 1\n\n当 x 时，y。\n', 'utf8')
      },
    })
    const result = await engine(host).run(true)
    expect(result.candidates).toContain(CHANGE_HEADING + ' 1')
    expect(result.wrote).toBe(true)
    expect(readFileSync(paths.marker, 'utf8')).toBe(String(NOW))
  })

  it('starts the next window where the last one succeeded', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-'))
    const paths = dreamPaths(dir, localDate(NOW))
    mkdirSync(join(paths.marker, '..'), { recursive: true })
    writeFileSync(paths.marker, String(NOW - 5 * 86_400_000), 'utf8')

    let seenSince = 0
    const host = hostAt(dir, {
      events: async (_id: string, since: number): Promise<RawEvent[]> => {
        seenSince = since
        return []
      },
    })
    await engine(host).run(true)
    expect(seenSince).toBe(NOW - 5 * 86_400_000)
  })
})

describe('DreamEngine.inspect', () => {
  it('counts the tree the way a run would read it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-'))
    const paths = dreamPaths(dir, localDate(NOW))
    mkdirSync(join(paths.root, 'inbox'), { recursive: true })
    writeFileSync(join(paths.root, 'inbox', '2026-11-11.md'), 'a\nb\n\nc\n', 'utf8')
    mkdirSync(paths.topics, { recursive: true })
    writeFileSync(join(paths.topics, 'one.md'), 'x', 'utf8')
    writeFileSync(join(paths.topics, 'two.md'), 'y', 'utf8')
    // Not a topic: the count is what the recall index would show, so it counts
    // the files the index reads and nothing else.
    writeFileSync(join(paths.topics, 'notes.txt'), 'z', 'utf8')

    const state = engine(hostAt(dir)).inspect()
    expect(state.inboxLines).toBe(3)
    expect(state.topics).toBe(2)
    expect(state.dueReasons).toContain('3 条收件箱')
    // A bot that never dreamed has no date to show; the card says 从没.
    expect(state.lastSuccessAt).toBeUndefined()
  })

  it('says nothing is due when the last dream was recent and the inbox is empty', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dream-'))
    const paths = dreamPaths(dir, localDate(NOW))
    mkdirSync(join(paths.marker, '..'), { recursive: true })
    writeFileSync(paths.marker, String(NOW - 60 * 60 * 1000), 'utf8')

    const state = engine(hostAt(dir)).inspect()
    expect(state.lastSuccessAt).toBe(NOW - 60 * 60 * 1000)
    expect(state.dueReasons).toEqual([])
    expect(state.inboxLines).toBe(0)
  })
})
