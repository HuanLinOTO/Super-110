import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import type { DreamTaskContext, DreamWindow, L0Event } from '@super110/dreaming'
import { ImpressionStore } from '../src/store.ts'
import { impressionTask } from '../src/task.ts'

const DATE = '2026-12-06'
const UNTIL = Date.UTC(2026, 11, 6, 20, 0, 0)
const SINCE = UNTIL - 86_400_000

/** One rendered message, exactly as the resident session records it. */
function msg(seq: number, uid: string, name: string, said: string, role: 'owner' | 'member' = 'member'): L0Event {
  return {
    id: 'super110-super#' + seq,
    at: SINCE + seq * 1000,
    type: 'user',
    text: '<msg source="onebot" sender="' + name + '(' + uid + ')">' + said + '</msg>',
    session: 'super110-super',
    role,
    senderId: uid,
  }
}

function scenario(events: readonly L0Event[], options: { isTombstoned?: (name: string) => boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'impression-task-'))
  const store = new ImpressionStore({ root: join(dir, 'people'), ...options })
  const window: DreamWindow = { since: SINCE, until: UNTIL, events: [...events], tickets: [], truncated: false }
  const ctx: DreamTaskContext = {
    stateDir: dir,
    date: DATE,
    since: SINCE,
    until: UNTIL,
    window,
    owners: ['onebot:10001'],
    dir: join(dir, 'dreams', DATE, 'people'),
  }
  const task = impressionTask({ store: () => store, idleDays: 1, minEvents: 2, maxPeople: 8 })
  return { dir, store, ctx, task, cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

const CHANGES = [
  '## 变更 1',
  '',
  'action: add',
  'topic: onebot:10001',
  'name: 小明',
  'evidence: [super110-super#1, super110-super#2]',
  '原因：三条自己说的话',
  '',
  '说话很短，长回复会被他打断；在做一个 QQ 机器人，问起进展会认真回答。',
].join('\n')

describe('impressionTask.input', () => {
  it('lists a person who spoke enough and drops a passer-by', () => {
    const s = scenario([
      msg(1, '10001', '小明', '太长了', 'owner'),
      msg(2, '10001', '小明', '别叫大佬'),
      msg(3, '111', '路人', '在吗'),
    ])
    const text = s.task.input(s.ctx) ?? ''
    expect(text).toContain('onebot:10001')
    expect(text).toContain('[super110-super#1]')
    // One line in three days is how a passer-by becomes a permanent file.
    expect(text).not.toContain('onebot:111')
    s.cleanup()
  })

  it('says nothing when the window is only passers-by', () => {
    const s = scenario([msg(1, '111', '路人', '在吗')])
    expect(s.task.input(s.ctx)).toBeUndefined()
    s.cleanup()
  })

  it('carries the existing impression so a quiet week does not erase it', () => {
    const s = scenario([
      msg(1, '10001', '小明', '太长了'),
      msg(2, '10001', '小明', '在做一个机器人'),
    ])
    s.store.write({
      person: 'onebot:10001',
      name: '小明',
      impression: '上一轮记下的印象。',
      evidence: [{ id: 'super110-super#0' }],
      updated: '2026-12-01',
    })
    const text = s.task.input(s.ctx) ?? ''
    expect(text).toContain('上一轮记下的印象。')
    s.cleanup()
  })
})

describe('impressionTask.apply', () => {
  it('writes the impression the session asked for', () => {
    const s = scenario([])
    const applied = s.task.apply(CHANGES, s.ctx)
    expect(applied).toEqual([
      { action: 'add', topic: 'onebot:10001', ok: true, detail: '新建 ' + join(s.dir, 'people', 'onebot-10001.md') },
    ])
    const [hit] = s.store.query('10001')
    expect(hit?.name).toBe('小明')
    expect(hit?.impression).toBe('说话很短，长回复会被他打断；在做一个 QQ 机器人，问起进展会认真回答。')
    expect(hit?.updated).toBe(DATE)
    s.cleanup()
  })

  it('flattens bullets a session wrote anyway', () => {
    const s = scenario([])
    const bullets = CHANGES.replace(
      '说话很短，长回复会被他打断；在做一个 QQ 机器人，问起进展会认真回答。',
      '- 说话很短\n- 在做一个 QQ 机器人',
    )
    expect(s.task.apply(bullets, s.ctx)[0]?.ok).toBe(true)
    const [hit] = s.store.query('10001')
    expect(hit?.impression).toBe('说话很短；在做一个 QQ 机器人')
    s.cleanup()
  })

  it('refuses a block with no evidence', () => {
    const s = scenario([])
    const noEvidence = CHANGES.replace('evidence: [super110-super#1, super110-super#2]', 'evidence: []')
    expect(s.task.apply(noEvidence, s.ctx)).toEqual([
      { action: 'add', topic: 'onebot:10001', ok: false, detail: '没有证据' },
    ])
    expect(s.store.query('10001')).toEqual([])
    s.cleanup()
  })

  it('refuses somebody on the forget-list', () => {
    const s = scenario([], { isTombstoned: (name) => name === 'onebot:10001' })
    const applied = s.task.apply(CHANGES, s.ctx)
    expect(applied[0]?.ok).toBe(false)
    expect(applied[0]?.detail).toBe('tombstoned')
    s.cleanup()
  })

  it('retires rather than deletes', () => {
    const s = scenario([])
    s.task.apply(CHANGES, s.ctx)
    const retire = ['## 变更 1', '', 'action: delete', 'topic: onebot:10001', '原因：认错人了'].join('\n')
    expect(s.task.apply(retire, s.ctx)[0]?.ok).toBe(true)
    expect(s.store.query('10001')).toEqual([])
    expect(readFileSync(join(s.dir, 'people', 'onebot-10001.md'), 'utf8')).toContain('superseded_reason: 认错人了')
    s.cleanup()
  })
})

describe('impressionTask.due', () => {
  it('is due after a quiet night or as soon as anything is waiting', () => {
    const s = scenario([])
    expect(s.task.due({ at: UNTIL, inboxLines: 0, failedTickets: 0, daysSince: 0.5 })).toEqual([])
    expect(s.task.due({ at: UNTIL, inboxLines: 3, failedTickets: 0, daysSince: 0.5 })).toEqual(['3 条收件箱'])
    expect(s.task.due({ at: UNTIL, inboxLines: 0, failedTickets: 0, daysSince: 2 })).toEqual(['距上次整理人物 2 天'])
    expect(s.task.due({ at: UNTIL, inboxLines: 0, failedTickets: 0, daysSince: Number.POSITIVE_INFINITY })).toEqual(['还没整理过人物'])
    s.cleanup()
  })
})

describe('impressionTask.prompt', () => {
  it('names its own files and asks for one paragraph, not a list', () => {
    const s = scenario([])
    const prompt = s.task.prompt({ ...s.ctx, inputPath: '/tmp/input.md', outputPath: '/tmp/changes.md' })
    expect(prompt).toContain('/tmp/input.md')
    expect(prompt).toContain('/tmp/changes.md')
    expect(prompt).toContain('evidence')
    expect(prompt).toContain('## 变更')
    // The key, and the shape of the value: a person is one row, and the value is
    // one paragraph. A prompt that asks for bullets gets a log back.
    expect(prompt).toContain('platform:user_id')
    expect(prompt).toContain('一段话')
    // The categories a person asked for, in the prompt rather than in a comment
    // nobody reads.
    expect(prompt).toContain('最近在干什么')
    expect(prompt).toContain('说话风格')
    expect(prompt).toContain('生气')
    s.cleanup()
  })
})
