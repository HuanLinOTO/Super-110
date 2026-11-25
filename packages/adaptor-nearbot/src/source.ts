import { setTimeout as delay } from 'node:timers/promises'
import { RecentTraffic, type DeliverReceipt, type OutboundMessage, type Source, type SourceFactory, type SourceHost, type SourceStatus, type ThreadRef } from '@super110/core'

export const NEARBOT_KIND = 'nearbot'

export interface Credentials {
  url: string
  token: string
}

interface Command {
  id: string
  leaseId: string
  botId: string
  sessionId: string
  body: string
}

interface Pending {
  readonly sessionId: string
  leaseId: string
  reply?: { readonly body: string; readonly thread: ThreadRef }
  sending?: Promise<void>
  delivered?: boolean
}

interface BindingState {
  readonly commands: Map<string, Pending>
  remoteBot?: string
}

export function nearBotFactory(): SourceFactory {
  const states = new WeakMap<Credentials, BindingState>()
  return {
    kind: NEARBOT_KIND,
    create(instance, raw, host) {
      const credentials = raw as Credentials
      let state = states.get(credentials)
      if (state === undefined) {
        state = { commands: new Map() }
        states.set(credentials, state)
      }
      return new NearBotSource(instance, credentials, host, state)
    },
  }
}

function readCommand(raw: unknown): Command {
  const { type, id, leaseId, botId, sessionId, body } = (raw ?? {}) as Record<string, unknown>
  if (type !== 'session.message' || typeof id !== 'string' || !id ||
      typeof leaseId !== 'string' || !leaseId || typeof botId !== 'string' || !botId ||
      typeof sessionId !== 'string' || !sessionId || typeof body !== 'string') {
    throw new Error('invalid NearBot command')
  }
  return { id, leaseId, botId, sessionId, body }
}

function validateText(text: string, field: string, limit: number): string {
  text = text.trim()
  if (!text || Buffer.byteLength(text, 'utf8') > limit) {
    throw new Error(`NearBot ${field} must contain 1–${limit} UTF-8 bytes`)
  }
  return text
}

export class NearBotSource implements Source {
  readonly kind = NEARBOT_KIND
  private readonly origin: string
  private readonly inbound = new RecentTraffic()
  private readonly outbound = new RecentTraffic()
  private abort: AbortController | undefined
  private loop: Promise<void> | undefined
  private link: SourceStatus['link'] = 'down'
  private detail: string | undefined
  constructor(
    readonly instance: string,
    private readonly config: Credentials,
    private readonly host: SourceHost,
    private readonly state: BindingState = { commands: new Map() },
  ) {
    let url: URL
    try {
      url = new URL(config.url)
    } catch {
      throw new Error('NearBot url must be an HTTP(S) origin')
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) {
      throw new Error('NearBot url must be an HTTP(S) origin')
    }
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('NearBot requires HTTPS except on loopback')
    }
    this.origin = url.origin
  }

  status(): SourceStatus {
    return {
      link: this.link,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      endpoint: this.origin,
      inboundPerMinute: this.inbound.perMinute(),
      outboundPerMinute: this.outbound.perMinute(),
      ...(this.state.remoteBot === undefined ? {} : { self: { id: this.state.remoteBot, name: 'NearBot' } }),
    }
  }

  async start(): Promise<void> {
    if (this.abort !== undefined) return
    this.abort = new AbortController()
    this.link = 'connecting'
    this.detail = undefined
    this.loop = this.poll(this.abort.signal)
  }

  async stop(): Promise<void> {
    this.abort?.abort()
    await this.loop
    this.abort = undefined
    this.loop = undefined
    this.link = 'down'
  }

  private async poll(signal: AbortSignal): Promise<void> {
    let backoff = 1000
    while (!signal.aborted) {
      try {
        const res = await this.post('commands', signal, 20_000)
        if (res.status === 200) await this.accept(readCommand(await res.json().catch(() => undefined)))
        else if (res.status !== 204) await this.fail(res, 'commands')
        backoff = 1000
        this.link = 'up'
        this.detail = undefined
      } catch (error) {
        if (signal.aborted) break
        this.link = 'down'
        this.detail = error instanceof Error ? error.message : 'NearBot poll failed'
        this.host.log('warn', this.detail)
        await delay(backoff, undefined, { signal }).catch(() => {})
        backoff = Math.min(backoff * 2, 30_000)
      }
    }
  }

  private async accept(command: Command): Promise<void> {
    if (this.state.remoteBot !== undefined && this.state.remoteBot !== command.botId) {
      throw new Error('NearBot token returned a command for a different Bot')
    }
    this.state.remoteBot = command.botId
    const known = this.state.commands.get(command.id)
    if (known !== undefined) {
      if (known.sessionId !== command.sessionId) throw new Error('NearBot command changed session')
      known.leaseId = command.leaseId
      const reply = known.reply
      if (reply !== undefined && !known.delivered) {
        await known.sending?.catch(() => {})
        if (await this.sendReply(command.id, known, reply.body)) this.host.onReplyDelivered?.(reply.thread)
      }
      return
    }
    this.state.commands.set(command.id, { sessionId: command.sessionId, leaseId: command.leaseId })
    this.inbound.hit()
    await this.host.ingest({
      eventId: command.id,
      thread: { source: this.kind, instance: this.instance, channel: 'session', channelId: command.sessionId, replyToMessageId: command.id },
      sender: { id: command.sessionId, name: 'NearBot user' },
      text: command.body,
      attachments: [],
      addressed: true,
      origin: 'person',
    })
  }

  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    if (thread.source !== this.kind || thread.instance !== this.instance || thread.channel !== 'session') {
      throw new Error('thread does not belong to this NearBot source')
    }
    const id = thread.replyToMessageId
    const command = id === undefined ? undefined : this.state.commands.get(id)
    if (id === undefined || command === undefined || command.sessionId !== thread.channelId || command.delivered) {
      throw new Error('no unanswered NearBot command for this reply')
    }
    if (message.progress || (message.attachments?.length ?? 0) > 0) {
      throw new Error('NearBot accepts one plain-text conclusion per command, without progress or attachments')
    }
    const body = validateText(message.text ?? '', 'reply', 16_000)
    if (command.reply !== undefined && command.reply.body !== body) {
      throw new Error('a different NearBot reply is already pending for this command')
    }
    command.reply = { body, thread }
    await this.sendReply(id, command, body)
    return { thread }
  }

  private async sendReply(id: string, command: Pending, body: string): Promise<boolean> {
    if (command.delivered) return false
    if (command.sending !== undefined) {
      await command.sending
      return false
    }
    const signal = this.activeSignal()
    const sending = (async () => {
      const res = await this.post('events', signal, 10_000, {
        type: 'session.reply', commandId: id, leaseId: command.leaseId, body,
      })
      if (res.status !== 204) await this.fail(res, 'reply')
      command.delivered = true
      delete command.reply
      this.outbound.hit()
    })()
    command.sending = sending
    try {
      await sending
      return true
    } finally {
      delete command.sending
    }
  }

  async requestApproval(title: string, body: string): Promise<string> {
    const res = await this.post('events', this.activeSignal(), 10_000, {
      type: 'approval.request', title: validateText(title, 'approval title', 200),
      body: validateText(body, 'approval body', 16_000),
    })
    if (res.status !== 201) await this.fail(res, 'approval')
    const data = await res.json().catch(() => undefined) as { id?: unknown } | undefined
    if (typeof data?.id !== 'string') throw new Error('invalid NearBot approval response')
    return data.id
  }

  private activeSignal(): AbortSignal {
    if (this.abort === undefined || this.abort.signal.aborted) throw new Error('NearBot source is stopped')
    return this.abort.signal
  }

  private async post(path: 'commands' | 'events', signal: AbortSignal, timeout: number, event?: object): Promise<Response> {
    try {
      return await fetch(`${this.origin}/api/bridge/${path}`, {
        method: 'POST',
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${this.config.token}`,
          ...(event === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(event === undefined ? {} : { body: JSON.stringify(event) }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      })
    } catch {
      throw new Error(`NearBot ${path} request failed`)
    }
  }

  private async fail(res: Response, operation: string): Promise<never> {
    await res.body?.cancel()
    throw new Error(`NearBot ${operation} returned HTTP ${res.status}`)
  }
}
