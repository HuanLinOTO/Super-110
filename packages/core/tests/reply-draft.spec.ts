import type { AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { describe, expect, it } from 'vitest'
import type { ThreadRef } from '../src/domain/model.ts'
import { ReplyDrafts } from '../src/outbound/reply-draft.ts'

const chat: ThreadRef = { source: 'nearbot', instance: 'inbox', channel: 'session', channelId: 'chat-1', replyToMessageId: 'command-1' }
const other: ThreadRef = { ...chat, channelId: 'chat-2', replyToMessageId: 'command-2' }

function stream() {
  const shown: { thread: ThreadRef; text: string }[] = []
  const drafts = new ReplyDrafts({
    target: (to) => to === undefined ? chat : to === 'nearbot:inbox:session:chat-2' ? other : undefined,
    draft: (thread, text) => shown.push({ thread, text }),
  })
  let index = 0
  const frame = (chunk: unknown, attemptId = 'attempt-1') =>
    drafts.observe({ type: 'chunk', attemptId, revision: index, index: index++, time: 0, chunk } as unknown as AssistantStreamFrame)
  const start = (attemptId = 'attempt-1') =>
    drafts.observe({ type: 'start', attemptId, revision: 0, turn: 1, step: 1 } as unknown as AssistantStreamFrame)
  const delta = (block: number, argumentsDelta: string, name?: string) =>
    frame({ type: 'tool-call-delta', index: block, id: 'call-' + block, ...(name === undefined ? {} : { name }), argumentsDelta })
  return { shown, start, frame, delta }
}

describe('ReplyDrafts', () => {
  it('previews the cumulative conclusion text of super110_reply as it streams', () => {
    const s = stream()
    s.start()
    s.frame({ type: 'text-delta', index: 0, text: 'thinking aloud' })
    s.frame({ type: 'block-start', index: 1, blockType: 'tool-call' })
    s.delta(1, '{"te', 'super110_reply')
    s.delta(1, 'xt":"Hel')
    s.delta(1, 'lo\\u00')
    s.delta(1, 'e9 world')
    s.delta(1, '","kind":"conclusion"}')
    expect(s.shown).toEqual([
      { thread: chat, text: 'Hel' },
      { thread: chat, text: 'Hello' },
      { thread: chat, text: 'Helloé world' },
    ])
  })

  it('shows nothing for a progress reply or another tool', () => {
    const s = stream()
    s.start()
    s.delta(0, '{"kind":"progress","text":"Still checking', 'super110_reply')
    s.delta(1, '{"text":"not a reply', 'super110_dispatch')
    expect(s.shown).toEqual([])
  })

  it('waits for an unfinished kind and target before showing anything', () => {
    const s = stream()
    s.start()
    s.delta(0, '{"kind":"conc', 'super110_reply')
    s.delta(0, 'lusion","to":"nearbot:inbox:session:ch')
    s.delta(0, 'at-2","text":"Answer')
    expect(s.shown).toEqual([{ thread: other, text: 'Answer' }])
  })

  it('previews a conclusion before kind arrives and stops if it turns out to be progress', () => {
    const s = stream()
    s.start()
    s.delta(0, '{"text":"Draft', 'super110_reply')
    s.delta(0, ' text","kind":"progress"}')
    expect(s.shown).toEqual([{ thread: chat, text: 'Draft' }])
  })

  it('keeps parallel calls apart and forgets them when a new attempt starts', () => {
    const s = stream()
    s.start()
    s.delta(0, '{"text":"First', 'super110_reply')
    s.delta(1, '{"to":"nearbot:inbox:session:chat-2","text":"Second', 'super110_reply')
    s.start('attempt-2')
    s.delta(0, '"}')
    expect(s.shown).toEqual([{ thread: chat, text: 'First' }, { thread: other, text: 'Second' }])
  })

  it('shows nothing while the target cannot be resolved', () => {
    const s = stream()
    s.start()
    s.delta(0, '{"to":"unknown","text":"Lost', 'super110_reply')
    expect(s.shown).toEqual([])
  })
})
