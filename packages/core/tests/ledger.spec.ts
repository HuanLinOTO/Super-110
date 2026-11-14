import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { LEDGER_MAX_TEXT, MessageLedger, ledgerDay } from '../src/journal/ledger.ts'
import type { MessageRecord } from '../src/journal/ledger.ts'
import type { ThreadRef } from '../src/domain/model.ts'

const thread: ThreadRef = {
  source: 'onebot',
  instance: 'default',
  channel: 'group',
  channelId: '747348481',
  channelName: 'sharepoint',
}

/** One record with the fields a test does not care about filled in. */
function record(overrides: Partial<MessageRecord> = {}): MessageRecord {
  return {
    at: 1_700_000_000_000,
    direction: 'in',
    thread,
    sender: { id: '3509949348', name: 'huanlin' },
    text: '在吗',
    attachments: 0,
    verdict: 'woken',
    ...overrides,
  }
}

describe('MessageLedger', () => {
  let dir: string
  let now: number

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 's110-ledger-'))
    now = 1_700_000_000_000
  })

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  const ledger = (keepDays?: number): MessageLedger =>
    new MessageLedger({ dir, ...(keepDays === undefined ? {} : { keepDays }), now: () => now })

  it('reads an empty directory as no messages rather than failing', async () => {
    expect(await ledger().read(10)).toEqual([])
  })

  it('gives back what it was told, newest first', async () => {
    const log = ledger()
    log.append(record({ at: 1_700_000_000_000, text: '第一句' }))
    log.append(record({ at: 1_700_000_005_000, text: '第二句', direction: 'out', verdict: 'sent' }))
    const read = await log.read(10)
    expect(read.map((entry) => entry.text)).toEqual(['第二句', '第一句'])
    // The whole record survives the round trip, not just the field under test:
    // the feed draws the thread and the sender from it.
    expect(read[1]?.thread.channelName).toBe('sharepoint')
    expect(read[1]?.sender?.name).toBe('huanlin')
    expect(read[0]?.verdict).toBe('sent')
  })

  it('stops at the limit, keeping the newest', async () => {
    const log = ledger()
    for (let index = 0; index < 5; index += 1) {
      log.append(record({ at: 1_700_000_000_000 + index * 1000, text: 'm' + String(index) }))
    }
    const read = await log.read(2)
    expect(read.map((entry) => entry.text)).toEqual(['m4', 'm3'])
  })

  it('keeps the conditions the gate decided on', async () => {
    const log = ledger()
    log.append(record({ addressed: false, origin: 'person' }))
    const [entry] = await log.read(1)
    // The panel shows these beside the verdict, so a round trip that drops them
    // would quietly turn "not addressed" into "unknown".
    expect(entry?.addressed).toBe(false)
    expect(entry?.origin).toBe('person')
  })

  it('clips a long message so one report cannot own the file', async () => {
    const log = ledger()
    const long = 'x'.repeat(LEDGER_MAX_TEXT + 500)
    log.append(record({ text: long }))
    const [entry] = await log.read(1)
    expect(entry?.text).toHaveLength(LEDGER_MAX_TEXT)
  })

  it('writes one file per local day and reads across them', async () => {
    const log = ledger()
    const today = 1_700_000_000_000
    const yesterday = today - 86_400_000
    log.append(record({ at: yesterday, text: '昨天' }))
    log.append(record({ at: today, text: '今天' }))
    now = today
    const read = await log.read(10)
    expect(read.map((entry) => entry.text)).toEqual(['今天', '昨天'])
  })

  it('does not read days past keepDays', async () => {
    now = 1_700_000_000_000
    const old = now - 5 * 86_400_000
    await writeFile(
      join(dir, ledgerDay(old) + '.jsonl'),
      JSON.stringify(record({ at: old, text: '太旧了' })) + '\n',
      'utf8',
    )
    expect(await ledger(2).read(10)).toEqual([])
    expect((await ledger(7).read(10)).map((entry) => entry.text)).toEqual(['太旧了'])
  })

  it('skips the half-written line a killed process leaves behind', async () => {
    now = 1_700_000_000_000
    const path = join(dir, ledgerDay(now) + '.jsonl')
    await writeFile(
      path,
      JSON.stringify(record({ text: '完整的' })) + '\n' + '{"at":1,"direction":"in"',
      'utf8',
    )
    const read = await ledger().read(10)
    expect(read.map((entry) => entry.text)).toEqual(['完整的'])
  })
})
