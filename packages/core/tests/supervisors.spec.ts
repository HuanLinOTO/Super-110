import { describe, expect, it } from 'vitest'
import { Supervisors } from '../src/agent/supervisors.ts'
import type { SuperSession } from '../src/agent/super-session.ts'

function fakeSuper(name: string, log: string[]): SuperSession {
  return {
    name,
    dispose: async () => {
      log.push('dispose:' + name)
    },
  } as unknown as SuperSession
}

describe('Supervisors', () => {
  it('builds one Super per Bot on first use and hands the same one back', () => {
    const built: string[] = []
    const pool = new Supervisors({
      resident: fakeSuper('resident', []),
      build: (botId) => {
        built.push(botId)
        return fakeSuper(botId, [])
      },
    })
    const first = pool.of('bot-a')
    expect(pool.of('bot-a')).toBe(first)
    // A Guest with an idle Bot pays for nothing: only the Bot that worked exists.
    expect(built).toEqual(['bot-a'])
    expect(pool.of(undefined)).toBe(pool.own)
    expect(pool.ids).toEqual(['bot-a'])
  })

  it('drops a Bot Super when its persona changes, so the next worker reopens it', async () => {
    const log: string[] = []
    let persona = 'one'
    const pool = new Supervisors({
      resident: fakeSuper('resident', log),
      build: (botId) => fakeSuper(botId + ':' + persona, log),
    })
    const before = pool.of('bot-a')
    await pool.forget('bot-a')
    expect(log).toEqual(['dispose:bot-a:one'])
    persona = 'two'
    expect(pool.of('bot-a')).not.toBe(before)
    expect(pool.ids).toEqual(['bot-a'])
  })

  it('releases every Bot Super on shutdown and leaves the resident one to its owner', async () => {
    const log: string[] = []
    const pool = new Supervisors({ resident: fakeSuper('resident', log), build: (botId) => fakeSuper(botId, log) })
    pool.of('bot-a')
    pool.of('bot-b')
    await pool.disposeAll()
    expect(log).toEqual(['dispose:bot-a', 'dispose:bot-b'])
    expect(pool.ids).toEqual([])
    expect(pool.own).toBeDefined()
  })
})
