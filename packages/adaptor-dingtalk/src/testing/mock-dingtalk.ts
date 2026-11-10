/**
 * A DingTalk stand-in, for tests and for local dry runs.
 *
 * It stands in at the two boundaries the adapter actually has — `fetch` for HTTP
 * and a socket factory for the Stream — rather than at the network. Every code
 * path therefore runs with no port, no dependency and no flakiness from a real
 * connection, while the URLs and paths the adapter builds are still parsed, so a
 * wrong endpoint or a forgotten access token shows up as a failure rather than
 * passing silently.
 *
 * @module @super110/adaptor-dingtalk/testing/mock-dingtalk
 */

import type { DingtalkAck, DingtalkBotMessage, DingtalkFrame } from '../wire.ts'
import type { DingtalkSocket, DingtalkSocketFactory } from '../stream.ts'

/** One HTTP request the adapter made, as this fake received it. */
export interface MockCall {
  /** Path below the API origin, e.g. `/v1.0/robot/groupMessages/send`. */
  readonly path: string
  /** Decoded JSON body. */
  readonly body: Record<string, unknown>
  /** The access token header, when the call carried one. */
  readonly token: string | undefined
}

export interface MockDingtalkOptions {
  /** What the token endpoint hands out. */
  readonly accessToken?: string
  /** Lifetime in seconds, so a test can force a refresh with 0. */
  readonly expireIn?: number
  /** The socket endpoint the gateway names. */
  readonly endpoint?: string
  readonly ticket?: string
  /** Force a failure on the robot send APIs. */
  readonly sendFailure?: { readonly status: number; readonly code: string; readonly message: string }
  /** Echo the client secret back inside a gateway error, to prove the scrub works. */
  readonly echoSecretOnGateway?: boolean
}

/** One fake socket, with the received acks kept for assertions. */
export class MockSocket implements DingtalkSocket {
  onopen: (() => void) | null = null
  onmessage: ((event: { readonly data: unknown }) => void) | null = null
  onclose: ((event: { readonly code?: number; readonly reason?: string }) => void) | null = null
  onerror: ((event: unknown) => void) | null = null
  /** Every frame the adapter answered, in order. */
  readonly acks: DingtalkAck[] = []
  readonly sent: string[] = []
  closed = false

  constructor(private readonly onSent: (raw: string) => void) {}

  send(data: string): void {
    this.sent.push(data)
    let parsed: DingtalkAck
    try {
      parsed = JSON.parse(data) as DingtalkAck
    } catch {
      return
    }
    this.acks.push(parsed)
    this.onSent(data)
  }

  close(): void {
    this.closed = true
  }

  /** Open the socket the way a successful handshake would. */
  open(): void {
    this.onopen?.()
  }

  /** Deliver one frame from the platform. */
  receive(frame: DingtalkFrame): void {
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
}

export class MockDingtalk {
  /** Every HTTP request the adapter made, in order. */
  readonly calls: MockCall[] = []
  /** Every socket the adapter dialed, in order. */
  readonly sockets: MockSocket[] = []
  private readonly accessToken: string
  private readonly expireIn: number
  private readonly endpoint: string
  private readonly ticket: string
  private readonly sendFailure: MockDingtalkOptions['sendFailure']
  private readonly echoSecretOnGateway: boolean
  private frameSeq = 0

  constructor(options: MockDingtalkOptions = {}) {
    this.accessToken = options.accessToken ?? 'mock-access-token'
    this.expireIn = options.expireIn ?? 7200
    this.endpoint = options.endpoint ?? 'wss://wss-open-connection.example/connect'
    this.ticket = options.ticket ?? 'mock-ticket'
    this.sendFailure = options.sendFailure
    this.echoSecretOnGateway = options.echoSecretOnGateway ?? false
  }

  /** The token the fake platform hands out, for assertions. */
  get token(): string {
    return this.accessToken
  }

  /** Hand this to `DingtalkSource` as its `fetch`. */
  get fetch(): typeof globalThis.fetch {
    return ((input: string | URL | Request, init?: RequestInit) =>
      this.handle(String(input), init)) as typeof globalThis.fetch
  }

  /** Hand this to `DingtalkSource` as its `socketFactory`. */
  get socketFactory(): DingtalkSocketFactory {
    return (url: string) => {
      this.dialedUrls.push(url)
      const socket = new MockSocket(() => undefined)
      this.sockets.push(socket)
      // A real socket opens on its own once the handshake completes; doing it on
      // the next tick keeps the same ordering without a real connection.
      setTimeout(() => socket.open(), 0)
      return socket
    }
  }

  /** Every URL the factory was asked to dial, in order. */
  readonly dialedUrls: string[] = []

  /** The socket the adapter is currently using, if any. */
  get socket(): MockSocket | undefined {
    return this.sockets[this.sockets.length - 1]
  }

  /** The most recent HTTP call to this path. */
  lastCall(path: string): MockCall | undefined {
    for (let i = this.calls.length - 1; i >= 0; i--) {
      const entry = this.calls[i]
      if (entry !== undefined && entry.path === path) return entry
    }
    return undefined
  }

  /** Every HTTP call to this path. */
  allCalls(path: string): MockCall[] {
    return this.calls.filter((entry) => entry.path === path)
  }

  /**
   * Push one robot callback down the current socket.
   *
   * @param body - the callback body; ids are filled in when omitted.
   * @returns the frame that was pushed, for assertions.
   */
  pushBotMessage(body: Partial<DingtalkBotMessage> = {}): DingtalkFrame {
    const frame: DingtalkFrame = {
      specVersion: '1.0',
      type: 'CALLBACK',
      headers: {
        topic: '/v1.0/im/bot/messages/get',
        messageId: 'frame-' + ++this.frameSeq,
        contentType: 'application/json',
        time: String(Date.now()),
      },
      data: JSON.stringify({
        conversationType: '2',
        conversationId: 'cid-test==',
        conversationTitle: '测试群',
        msgId: 'msg-' + (body.msgId ?? String(++this.frameSeq)),
        msgtype: 'text',
        createAt: Date.now(),
        senderNick: '某甲',
        senderStaffId: 'staff-1',
        senderId: '$:LWCP_v1$sender-1',
        chatbotUserId: '$:LWCP_v1$robot-1',
        isInAtList: true,
        robotCode: 'ding-robot',
        text: { content: '在吗' },
        ...body,
      }),
    }
    this.socket?.receive(frame)
    return frame
  }

  /** Push a ping frame, which the adapter must echo back. */
  pushPing(opaque: string): DingtalkFrame {
    const frame: DingtalkFrame = {
      type: 'SYSTEM',
      headers: { topic: 'ping', messageId: 'ping-' + ++this.frameSeq, contentType: 'application/json' },
      data: JSON.stringify({ opaque }),
    }
    this.socket?.receive(frame)
    return frame
  }

  /** Push the frame DingTalk sends just before it hangs up. */
  pushDisconnect(reason = 'connection is expired'): DingtalkFrame {
    const frame: DingtalkFrame = {
      type: 'SYSTEM',
      headers: { topic: 'disconnect', messageId: 'drop-' + ++this.frameSeq, contentType: 'application/json' },
      data: JSON.stringify({ reason }),
    }
    this.socket?.receive(frame)
    return frame
  }

  /** Push any frame, including one the adapter is expected to ignore. */
  pushRaw(frame: DingtalkFrame): void {
    this.socket?.receive(frame)
  }

  private async handle(url: string, init: RequestInit | undefined): Promise<Response> {
    const path = new URL(url).pathname
    const body = init?.body === undefined || init.body === null || typeof init.body !== 'string'
      ? {}
      : (JSON.parse(init.body) as Record<string, unknown>)
    const headers = (init?.headers ?? {}) as Record<string, string>
    this.calls.push({ path, body, token: headers['x-acs-dingtalk-access-token'] })

    if (path === '/v1.0/oauth2/accessToken') {
      return json(200, { accessToken: this.accessToken, expireIn: this.expireIn })
    }
    if (path === '/v1.0/gateway/connections/open') {
      if (this.echoSecretOnGateway) {
        // A proxy that quotes the request back is exactly the leak the scrub is for.
        return json(400, { code: 'invalidClientIdOrSecret', message: 'got ' + String(body['clientSecret']) })
      }
      return json(200, { endpoint: this.endpoint, ticket: this.ticket })
    }
    if (path === '/v1.0/robot/groupMessages/send' || path === '/v1.0/robot/oToMessages/batchSend') {
      if (this.sendFailure !== undefined) {
        return json(this.sendFailure.status, { code: this.sendFailure.code, message: this.sendFailure.message })
      }
      return json(200, { processQueryKey: 'flow-' + (this.calls.length) })
    }
    return json(404, { code: 'NotFound', message: 'no such endpoint: ' + path })
  }
}

function json(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}
