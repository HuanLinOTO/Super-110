import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { ImpressionStore } from '../src/store.ts'
import { impressionTool } from '../src/tool.ts'

interface Answer {
  readonly ok: boolean
  readonly people: readonly { readonly person: string; readonly traits: readonly string[] }[]
  readonly message?: string
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'impression-tool-'))
  const store = new ImpressionStore({ root: dir })
  store.write({
    person: 'onebot:10001',
    name: '小明',
    traits: ['说话很短'],
    evidence: [{ id: 'super110-super#1', role: 'owner' }],
    updated: '2026-12-06',
  })
  const tool = impressionTool(() => store)
  const ask = async (args: { who: string; thread?: string }): Promise<Answer> =>
    (await tool.execute(args, {} as never)) as unknown as Answer
  return { tool, ask, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

describe('super110_impression', () => {
  it('is registered under the name the router whitelist names', () => {
    const s = setup()
    expect(s.tool.name).toBe('super110_impression')
    s.cleanup()
  })

  it('answers with the dossier it has', async () => {
    const s = setup()
    const answer = await s.ask({ who: '10001' })
    expect(answer.ok).toBe(true)
    expect(answer.people[0]?.person).toBe('onebot:10001')
    expect(answer.people[0]?.traits).toEqual(['说话很短'])
    s.cleanup()
  })

  it('says there is no dossier instead of guessing at one', async () => {
    const s = setup()
    const answer = await s.ask({ who: '陌生人' })
    expect(answer.ok).toBe(true)
    expect(answer.people).toEqual([])
    expect(answer.message).toBe('没有这个人的档案。')
    s.cleanup()
  })

  it('refuses an empty query', async () => {
    const s = setup()
    const answer = await s.ask({ who: '   ' })
    expect(answer.ok).toBe(false)
    s.cleanup()
  })

  it('takes no write parameter, because a claim about a person is made at night', () => {
    const s = setup()
    const schema = (s.tool as unknown as { parameters?: { properties?: Record<string, unknown> } }).parameters
    expect(Object.keys(schema?.properties ?? {}).sort()).toEqual(['thread', 'who'])
    s.cleanup()
  })
})
