import { describe, expect, it } from 'vitest'
import type { DeliverReceipt, InboundEvent, OutboundMessage, SourceHost, ThreadRef } from '@super110/core'
import { OneBotSource } from '../src/source.ts'
import type { SocketFactory } from '../src/client.ts'

const group: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' }
const privateChat: ThreadRef = { source: 'onebot', instance: 'default', channel: 'private', channelId: '3509949348' }

interface Fake {
  factory: SocketFactory
  sent: Record<string, unknown>[]
  /** Push a server-pushed event into the live socket. */
  emitEvent: (event: Record<string, unknown>) => void
  opened: () => boolean
}

/**
 * A stand-in OneBot implementation over the injected socket factory: it records
 * outgoing actions and answers them like the real thing does.
 */
function fakeServer(options: { retcode?: number } = {}): Fake {
  const sent: Record<string, unknown>[] = []
  let handlers: Record<string, ((event: unknown) => void)[]> = {}
  let open = false
  const factory: SocketFactory = () => {
    const socket = {
      readyState: 0,
      send(data: string) {
        const command = JSON.parse(data) as Record<string, unknown> & { action: string; echo: number }
        // Identity is a query, not a send: keeping it out of `sent` is what lets
        // a test say "nothing went out" and mean it.
        if (command.action === 'get_login_info') {
          setTimeout(() => {
            const payload = {
              status: 'ok', retcode: 0, data: { user_id: 2690838570, nickname: '谷谷布' }, echo: command.echo,
            }
            for (const handler of handlers['message'] ?? []) handler({ data: JSON.stringify(payload) })
          }, 0)
          return
        }
        sent.push(command)
        setTimeout(() => {
          const payload =
            command.action === 'get_group_info'
              ? { status: 'ok', retcode: 0, data: { group_id: 747348481, group_name: 'sharepoint' }, echo: command.echo }
              : command.action === 'get_group_root_files'
              ? {
                  status: 'ok',
                  retcode: options.retcode ?? 0,
                  data: {
                    files: [
                      {
                        group_id: 747348481,
                        file_id: '/aa11',
                        file_name: '周报.pdf',
                        busid: 102,
                        file_size: 2048,
                        // Seconds on the wire, like every OneBot timestamp.
                        upload_time: 1_700_000_000,
                        download_times: 3,
                        uploader: 3509949348,
                        uploader_name: '多玩幻灵qwq',
                      },
                      { file_id: '/bb22', file_name: 'notes.md', file_size: 12, upload_time: 1_700_000_100 },
                      { file_name: 'no-id-so-unreadable' },
                    ],
                  },
                  echo: command.echo,
                }
              : {
                  status: 'ok',
                  retcode: options.retcode ?? 0,
                  data: { message_id: 7000 + sent.length },
                  echo: command.echo,
                }
          for (const handler of handlers['message'] ?? []) handler({ data: JSON.stringify(payload) })
        }, 0)
      },
      close() {
        open = false
        socket.readyState = 3
        for (const handler of handlers['close'] ?? []) handler({ code: 1000 })
      },
      addEventListener(type: string, handler: (event: unknown) => void) {
        handlers = { ...handlers, [type]: [...(handlers[type] ?? []), handler] }
        if (type === 'open') {
          setTimeout(() => {
            open = true
            socket.readyState = 1
            handler({})
          }, 0)
        }
      },
    }
    return socket
  }
  return {
    factory,
    sent,
    opened: () => open,
    emitEvent: (event) => {
      for (const handler of handlers['message'] ?? []) handler({ data: JSON.stringify(event) })
    },
  }
}

function host(): { host: SourceHost; ingested: InboundEvent[] } {
  const ingested: InboundEvent[] = []
  return {
    ingested,
    host: {
      ingest: async (event) => {
        ingested.push(event)
      },
      log: () => {},
    },
  }
}

function sourceOf(fake: Fake, sink: SourceHost): OneBotSource {
  return new OneBotSource(
    {
      instance: 'default',
      endpoint: 'ws://127.0.0.1:3001',
      token: 'secret',
      selfId: '2690838570',
      reconnectDelayMs: 60_000,
      requestTimeoutMs: 2000,
      minSendIntervalMs: 0,
      socketFactory: fake.factory,
    },
    sink,
  )
}

describe('OneBotSource delivery', () => {
  it('sends a group reply as send_group_msg with the group id', async () => {
    const fake = fakeServer()
    const { host: sink } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    const receipt = await source.deliver(group, { text: '在' })
    expect(fake.sent[0]?.action).toBe('send_group_msg')
    expect((fake.sent[0]?.params as { group_id: number }).group_id).toBe(747348481)
    expect(receipt.messageId).toBe('7001')
  })

  it('sends a private reply as send_private_msg', async () => {
    const fake = fakeServer()
    const { host: sink } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    await source.deliver(privateChat, { text: '在' })
    expect(fake.sent[0]?.action).toBe('send_private_msg')
    expect((fake.sent[0]?.params as { user_id: number }).user_id).toBe(3509949348)
  })

  it('puts the sentence before the pictures it refers to', async () => {
    const fake = fakeServer()
    const { host: sink } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    await source.deliver(group, { text: '图在下面', attachments: ['/tmp/card.png'] })
    const segments = (fake.sent[0]?.params as { message: { type: string }[] }).message
    expect(segments.map((s) => s.type)).toEqual(['text', 'image'])
  })

  it('sends a document as a file segment, with the name a reader sees', async () => {
    const fake = fakeServer()
    const { host: sink } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    await source.deliver(group, {
      text: '报告在这',
      attachments: [{ kind: 'file', path: '/tmp/report.pdf', name: '周报.pdf' }],
    })
    const segments = (fake.sent[0]?.params as { message: unknown[] }).message
    expect(segments).toEqual([
      { type: 'text', data: { text: '报告在这' } },
      { type: 'file', data: { file: '/tmp/report.pdf', name: '周报.pdf' } },
    ])
  })

  it('leaves the name off a file segment when the caller has none', async () => {
    const fake = fakeServer()
    const { host: sink } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    await source.deliver(group, { attachments: [{ kind: 'file', path: '/tmp/a.zip' }] })
    const segments = (fake.sent[0]?.params as { message: unknown[] }).message
    expect(segments).toEqual([{ type: 'file', data: { file: '/tmp/a.zip' } }])
  })

  it('refuses a thread owned by another source instead of guessing', async () => {
    const fake = fakeServer()
    const { host: sink } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    await expect(
      source.deliver({ ...group, source: 'feishu' }, { text: '在' }),
    ).rejects.toThrow(/refusing to deliver/)
    expect(fake.sent).toHaveLength(0)
  })

  it('refuses an empty message rather than spending a request on nothing', async () => {
    const fake = fakeServer()
    const { host: sink } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    await expect(source.deliver(group, {})).rejects.toThrow(/empty message/)
    expect(fake.sent).toHaveLength(0)
  })

  it('surfaces a non-zero retcode instead of reporting a phantom success', async () => {
    const fake = fakeServer({ retcode: 1200 })
    const { host: sink } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    await expect(source.deliver(group, { text: '在' })).rejects.toThrow(/send failed \(1200\)/)
  })
})

describe('OneBotSource inbound', () => {
  it('normalizes a pushed group message and hands it to the core', async () => {
    const fake = fakeServer()
    const { host: sink, ingested } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    fake.emitEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: 2690838570,
      message_id: 9001,
      group_id: 747348481,
      user_id: 10001,
      raw_message: '[CQ:at,qq=2690838570] 白屏了',
      sender: { user_id: 10001, nickname: '某甲' },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(ingested).toHaveLength(1)
    expect(ingested[0]?.addressed).toBe(true)
    // The group's own name is looked up, not taken from the sender's card.
    expect(ingested[0]?.thread.channelName).toBe('sharepoint')
  })

  it('recognizes a reply to a message this bot sent, after sending one', async () => {
    const fake = fakeServer()
    const { host: sink, ingested } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    await source.deliver(group, { text: '我来看看' })
    const ownId = '7001'
    fake.emitEvent({
      post_type: 'message',
      message_type: 'group',
      self_id: 2690838570,
      message_id: 9002,
      group_id: 747348481,
      user_id: 10001,
      raw_message: '[CQ:reply,id=' + ownId + '] 怎么样了',
      sender: { user_id: 10001, nickname: '某甲' },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(ingested[0]?.addressed).toBe(true)
  })

  it('ignores events it cannot use instead of throwing into the socket handler', async () => {
    const fake = fakeServer()
    const { host: sink, ingested } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    fake.emitEvent({ post_type: 'notice', sub_type: 'group_increase' })
    fake.emitEvent({ post_type: 'message', message_type: 'guild', message_id: 1 })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(ingested).toHaveLength(0)
  })

  it('stops delivering once stopped, failing loudly rather than silently', async () => {
    const fake = fakeServer()
    const { host: sink } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    await source.stop()
    await expect(source.deliver(group, { text: '在' })).rejects.toThrow(/not connected/)
  })
})

describe('OneBotSource group files', () => {
  it('reads the group file list and turns wire seconds into epoch milliseconds', async () => {
    const fake = fakeServer()
    const { host: sink } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    const files = await source.groupFiles('747348481')
    // The row with no file_id is dropped: nothing could be done with it.
    expect(files.map((entry) => entry.name)).toEqual(['周报.pdf', 'notes.md'])
    expect(files[0]).toEqual({
      id: '/aa11',
      name: '周报.pdf',
      bytes: 2048,
      uploadedAt: 1_700_000_000_000,
      uploaderId: '3509949348',
      uploaderName: '多玩幻灵qwq',
      downloads: 3,
    })
    expect(fake.sent[0]?.action).toBe('get_group_root_files')
    expect((fake.sent[0]?.params as { group_id: number }).group_id).toBe(747348481)
  })

  it('throws instead of reporting an empty group when the implementation refuses', async () => {
    const fake = fakeServer({ retcode: 1404 })
    const { host: sink } = host()
    const source = sourceOf(fake, sink)
    await source.start()
    await expect(source.groupFiles('747348481')).rejects.toThrow(/get_group_root_files failed \(1404\)/)
  })
})
