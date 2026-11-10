/**
 * A WeCom long-connection stand-in, for tests and for local dry runs.
 *
 * It stands in at the socket factory, which is the only boundary this adapter
 * has: no port, no address, no dependency and no flakiness from a real
 * connection, while the frames the adapter builds are still serialized and
 * parsed, so a wrong command name or a body shaped the way the platform would
 * refuse shows up as a failure rather than passing silently.
 *
 * The fake answers frames the way the real server does — including answering
 * asynchronously, because a fake that replies inside the same tick hides every
 * ordering bug a real round trip would expose.
 *
 * @module @super110/adaptor-wecom/testing/mock-wecom
 */

import type { WecomSocket, WecomSocketFactory } from '../socket.ts'
import type { WecomFrame, WecomMsgCallbackBody } from '../wire.ts'

export interface MockWecomOptions {
  /** The bot id this fake accepts in a subscribe frame. */
  readonly botId?: string
  /** The secret this fake accepts. */
  readonly botSecret?: string
  /** The endpoint the factory is asked to dial; only recorded. */
  readonly endpoint?: string
  /** Refuse the subscribe frame with this code, to test a rejected credential. */
  readonly subscribeError?: { readonly code: number; readonly message: string }
  /** Refuse every `aibot_send_msg` with this code, to test a refused send. */
  readonly sendError?: { readonly code: number; readonly message: string }
  /** Answer nothing at all, to test what an unanswered frame does. */
  readonly silent?: boolean
  /**
   * Answer everything except the heartbeat.
   *
   * A separate switch from {@link silent} because the two test different things:
   * a silent fake never gets past the subscribe frame, while this one connects
   * and then goes quiet, which is the shape of a link that died without saying so.
   */
  readonly silentPing?: boolean
  /** Answer everything except `aibot_send_msg`, to test an unanswered send. */
  readonly silentSend?: boolean
}

/** One socket the adapter dialed, with everything it wrote. */
export class MockSocket implements WecomSocket {
  onopen: (() => void) | null = null
  onmessage: ((event: { readonly data: unknown }) => void) | null = null
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  /** Every frame the adapter wrote, in order, already parsed. */
  readonly sent: WecomFrame[] = []
  /** Whether the adapter closed this socket. */
  closed = false

  constructor(private readonly onFrame?: (frame: WecomFrame) => void) {}

  send(data: string): void {
    let frame: WecomFrame
    try {
      frame = JSON.parse(data) as WecomFrame
    } catch {
      frame = { cmd: 'unparseable' }
    }
    this.sent.push(frame)
    this.onFrame?.(frame)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    // A real socket reports its own close event, and the adapter's reconnect
    // hangs off that event rather than off `close()` returning. A fake that
    // stayed silent here would make reconnect logic untestable.
    setTimeout(() => this.onclose?.({ code: 1000, reason: 'closed' }), 0)
  }

  /** Complete the handshake the way a real socket would. */
  open(): void {
    this.onopen?.()
  }

  /** Deliver one frame from the platform. */
  receive(frame: WecomFrame): void {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }

  /** Deliver a frame that is not JSON at all. */
  receiveRaw(raw: string): void {
    this.onmessage?.({ data: raw })
  }

  /** Drop the connection, the way a network would. */
  drop(code = 1006, reason = 'gone'): void {
    this.closed = true
    this.onclose?.({ code, reason })
  }

  /** Every frame with this command, in order. */
  framesOf(cmd: string): WecomFrame[] {
    return this.sent.filter((frame) => frame.cmd === cmd)
  }

  /** The most recent frame with this command. */
  lastFrame(cmd: string): WecomFrame | undefined {
    const frames = this.framesOf(cmd)
    return frames[frames.length - 1]
  }
}

export class MockWecom {
  /** Every socket the adapter dialed, in order. */
  readonly sockets: MockSocket[] = []
  /** Every URL the factory was asked to dial, in order. */
  readonly dialed: string[] = []
  private readonly botId: string
  private readonly botSecret: string
  private readonly subscribeError: MockWecomOptions['subscribeError']
  private readonly sendError: MockWecomOptions['sendError']
  private readonly silent: boolean
  private readonly silentPing: boolean
  private readonly silentSend: boolean
  private seq = 0

  constructor(options: MockWecomOptions = {}) {
    this.botId = options.botId ?? 'bot-1'
    this.botSecret = options.botSecret ?? 'bot-secret'
    this.subscribeError = options.subscribeError
    this.sendError = options.sendError
    this.silent = options.silent ?? false
    this.silentPing = options.silentPing ?? false
    this.silentSend = options.silentSend ?? false
  }

  /** The bot id this fake answers as, for assertions. */
  get selfBotId(): string {
    return this.botId
  }

  /** Hand this to `WecomSource` as its `socketFactory`. */
  get socketFactory(): WecomSocketFactory {
    return (url: string) => {
      this.dialed.push(url)
      const socket = new MockSocket((frame) => this.answer(frame, () => socket))
      this.sockets.push(socket)
      // A real socket opens once the handshake completes; doing it on the next
      // tick keeps the same ordering without a real connection.
      setTimeout(() => socket.open(), 0)
      return socket
    }
  }

  /** The socket the adapter is currently using, if any. */
  get socket(): MockSocket | undefined {
    return this.sockets[this.sockets.length - 1]
  }

  /**
   * Push one person's message down the current socket.
   *
   * @param input - the fields the test cares about; ids are filled in when omitted.
   * @returns the frame that was pushed, for assertions.
   */
  pushMessage(input: Partial<WecomMsgCallbackBody> = {}): WecomFrame {
    this.seq += 1
    const frame: WecomFrame = {
      cmd: 'aibot_msg_callback',
      headers: { req_id: 'callback_' + String(this.seq) },
      body: {
        msgid: 'msg-' + String(this.seq),
        aibotid: this.botId,
        chatid: 'chat-1',
        chattype: 'group',
        from: { userid: 'zhangsan' },
        msgtype: 'text',
        text: { content: '@十一灵 帮我看下' },
        create_time: Math.floor(Date.now() / 1000),
        ...input,
      },
    }
    this.socket?.receive(frame)
    return frame
  }

  /**
   * Push one platform event.
   *
   * @param eventType - the `eventtype` inside the event body.
   * @returns the frame that was pushed, for assertions.
   */
  pushEvent(eventType: string): WecomFrame {
    this.seq += 1
    const frame: WecomFrame = {
      cmd: 'aibot_event_callback',
      headers: { req_id: 'event_' + String(this.seq) },
      body: { event: { eventtype: eventType } },
    }
    this.socket?.receive(frame)
    return frame
  }

  /** Deliver a raw frame the adapter has to cope with, or ignore. */
  pushRaw(frame: WecomFrame): void {
    this.socket?.receive(frame)
  }

  /** Every frame the current socket wrote with this command. */
  framesOf(cmd: string): WecomFrame[] {
    return this.socket?.framesOf(cmd) ?? []
  }

  /** Answer one frame the way the server would: asynchronously, by req_id. */
  private answer(frame: WecomFrame, socketOf: () => MockSocket): void {
    if (this.silent) return
    if (this.silentPing && frame.cmd === 'ping') return
    if (this.silentSend && frame.cmd === 'aibot_send_msg') return
    const reqId = frame.headers?.req_id ?? ''
    if (reqId === '') return
    // A heartbeat and a subscribe are answered the same way as everything else:
    // that symmetry is what lets one pending map serve all of them.
    // The subscribe frame is the only one that proves a credential, so the fake
    // checks it the way the server does: a wrong secret must fail as a refusal,
    // not as a silently accepted connection.
    const subscribeBody = frame.body as { secret?: string } | undefined
    const wrongSecret = frame.cmd === 'aibot_subscribe' && (subscribeBody?.secret ?? '') !== this.botSecret
    const failure = wrongSecret
      ? { code: 40001, message: 'invalid bot secret' }
      : frame.cmd === 'aibot_subscribe'
        ? this.subscribeError
        : frame.cmd === 'aibot_send_msg'
          ? this.sendError
          : undefined
    const reply: WecomFrame = failure === undefined
      ? { headers: { req_id: reqId }, errcode: 0, errmsg: 'ok' }
      : { headers: { req_id: reqId }, errcode: failure.code, errmsg: failure.message }
    setTimeout(() => socketOf().receive(reply), 0)
  }
}
