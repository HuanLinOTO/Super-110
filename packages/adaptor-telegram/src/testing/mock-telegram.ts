/**
 * A Telegram Bot API stand-in, for tests and for local dry runs.
 *
 * It stands in at the `fetch` boundary rather than the network boundary: instead
 * of listening on a port it answers the same JSON envelopes, so every code path
 * in the source — getMe, long polling, sends, uploads — runs with no port, no
 * dependency and no flakiness from a real socket. The URL the source builds is
 * still parsed, so a wrong method name or a missing token shows up as a failure
 * rather than passing silently.
 *
 * @module @super110/adaptor-telegram/testing/mock-telegram
 */

import type { TelegramEntity, TelegramMessage, TelegramUpdate, TelegramUser } from '../wire.ts'

/** One request the source made, as this fake received it. */
export interface MockCall {
  /** Method name, taken from the URL path. */
  readonly method: string
  /** The bot token the source put in the URL. */
  readonly token: string
  /** JSON body, or the multipart fields with files summarized. */
  readonly params: Record<string, unknown>
}

export interface MockTelegramOptions {
  /** The bot's own identity, as `getMe` reports it. */
  readonly id?: number
  readonly username?: string
  readonly firstName?: string
  /** Force an error envelope on outbound sends, to test failure handling. */
  readonly sendError?: { readonly code: number; readonly description: string; readonly retryAfter?: number }
}

/** How long a fake long poll waits before answering with nothing. */
const POLL_SLICE_MS = 200

export class MockTelegram {
  /** Every request the source made, in order. */
  readonly calls: MockCall[] = []
  private readonly queue: TelegramUpdate[] = []
  private readonly waiters = new Set<() => void>()
  private readonly me: TelegramUser
  private readonly sendError: MockTelegramOptions['sendError']
  private nextUpdateId = 1
  private nextMessageId = 500

  constructor(options: MockTelegramOptions = {}) {
    this.me = {
      id: options.id ?? 7_000_000_001,
      is_bot: true,
      first_name: options.firstName ?? 'Super',
      username: options.username ?? 'super110_bot',
    }
    this.sendError = options.sendError
  }

  /** The bot's own id, as a string, which is how a thread spells it. */
  get selfId(): string {
    return String(this.me.id)
  }

  /** The bot's own username, without the `@`. */
  get selfUsername(): string {
    return this.me.username ?? ''
  }

  /** Hand this to `TelegramSource` as its `fetch`. */
  get fetch(): typeof globalThis.fetch {
    return ((input: string | URL | Request, init?: RequestInit) => this.handle(String(input), init)) as typeof globalThis.fetch
  }

  /** The most recent call with this method, if the source made one. */
  lastCall(method: string): MockCall | undefined {
    for (let i = this.calls.length - 1; i >= 0; i--) {
      const entry = this.calls[i]
      if (entry !== undefined && entry.method === method) return entry
    }
    return undefined
  }

  /** Every call with this method. */
  allCalls(method: string): MockCall[] {
    return this.calls.filter((entry) => entry.method === method)
  }

  /**
   * Queue one message as if a person had just sent it.
   *
   * @returns the update that was queued, for assertions.
   */
  injectMessage(input: {
    chatId: number | string
    chatType?: 'private' | 'group' | 'supergroup' | 'channel'
    chatTitle?: string
    fromId: number | string
    fromName?: string
    fromIsBot?: boolean
    messageId?: number
    text?: string
    entities?: readonly TelegramEntity[]
    /** Present when the message quotes another one. */
    replyTo?: { messageId: number; fromId: number | string; text?: string }
  }): TelegramUpdate {
    const chatType = input.chatType ?? 'private'
    const messageId = input.messageId ?? this.nextMessageId++
    const from: TelegramUser = {
      id: Number(input.fromId),
      is_bot: input.fromIsBot ?? false,
      first_name: input.fromName ?? 'mock',
    }
    const replyTo: TelegramMessage | undefined = input.replyTo === undefined
      ? undefined
      : {
          message_id: input.replyTo.messageId,
          from: { id: Number(input.replyTo.fromId), is_bot: false, first_name: 'mock' },
          chat: { id: Number(input.chatId), type: chatType },
          date: Math.floor(Date.now() / 1000),
          text: input.replyTo.text ?? '被引用的那句',
        }
    const message: TelegramMessage = {
      message_id: messageId,
      from,
      chat: {
        id: Number(input.chatId),
        type: chatType,
        ...(input.chatTitle === undefined ? {} : { title: input.chatTitle }),
      },
      date: Math.floor(Date.now() / 1000),
      ...(input.text === undefined ? {} : { text: input.text }),
      ...(input.entities === undefined ? {} : { entities: input.entities }),
      ...(replyTo === undefined ? {} : { reply_to_message: replyTo }),
    }
    const update: TelegramUpdate = { update_id: this.nextUpdateId++, message }
    this.queue.push(update)
    this.notify()
    return update
  }

  /** Queue an update the source is expected to ignore. */
  injectRaw(update: Omit<TelegramUpdate, 'update_id'>): TelegramUpdate {
    const queued: TelegramUpdate = { update_id: this.nextUpdateId++, ...update }
    this.queue.push(queued)
    this.notify()
    return queued
  }

  private async handle(url: string, init: RequestInit | undefined): Promise<Response> {
    const parsed = new URL(url)
    const segments = parsed.pathname.split('/').filter((part) => part !== '')
    // /bot<token>/<method>
    const token = (segments[0] ?? '').replace(/^bot/, '')
    const method = segments[1] ?? ''
    const params = await readParams(init)
    this.calls.push({ method, token, params })

    if (method === 'getMe') return envelope({ ok: true, result: this.me })
    if (method === 'getUpdates') return envelope({ ok: true, result: await this.updates(params) })
    if (method === 'sendMessage' || method === 'sendPhoto' || method === 'sendDocument') {
      if (this.sendError !== undefined) {
        return envelope({
          ok: false,
          error_code: this.sendError.code,
          description: this.sendError.description,
          ...(this.sendError.retryAfter === undefined
            ? {}
            : { parameters: { retry_after: this.sendError.retryAfter } }),
        })
      }
      return envelope({
        ok: true,
        result: {
          message_id: this.nextMessageId++,
          chat: { id: Number(params['chat_id']), type: 'private' },
          date: Math.floor(Date.now() / 1000),
        },
      })
    }
    return envelope({ ok: false, error_code: 404, description: 'Not Found' })
  }

  /** Answer one `getUpdates`, holding the call open the way the platform would. */
  private async updates(params: Record<string, unknown>): Promise<TelegramUpdate[]> {
    const offset = Number(params['offset'] ?? 0)
    const timeoutSec = Number(params['timeout'] ?? 0)
    // offset -1 asks for the last update only; that is how a fresh bot steps over
    // whatever queued while nothing was listening.
    if (offset < 0) {
      const last = this.queue[this.queue.length - 1]
      return last === undefined ? [] : [last]
    }
    const due = (): TelegramUpdate[] => this.queue.filter((update) => update.update_id >= offset)
    if (due().length > 0 || timeoutSec === 0) return due()
    await this.waitForPush(Math.min(timeoutSec * 1000, POLL_SLICE_MS))
    return due()
  }

  private waitForPush(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = (): void => {
        clearTimeout(timer)
        this.waiters.delete(done)
        resolve()
      }
      const timer = setTimeout(done, ms)
      this.waiters.add(done)
    })
  }

  private notify(): void {
    for (const waiter of [...this.waiters]) waiter()
  }
}

/** Read a request body into a plain record, summarizing any uploaded file. */
async function readParams(init: RequestInit | undefined): Promise<Record<string, unknown>> {
  const body = init?.body
  if (body === undefined || body === null) return {}
  if (typeof body === 'string') return JSON.parse(body) as Record<string, unknown>
  if (body instanceof FormData) {
    const out: Record<string, unknown> = {}
    for (const [key, value] of body.entries()) {
      out[key] = typeof value === 'string' ? value : { filename: value.name, size: value.size }
    }
    return out
  }
  return {}
}

function envelope(payload: unknown): Response {
  return new Response(JSON.stringify(payload), { status: 200, headers: { 'content-type': 'application/json' } })
}
