/**
 * The OneBot source: one configured connection, seen through the core contract.
 *
 * It owns four pieces of platform state and nothing else: the transport, the
 * ids of messages it sent (so a reply to one is recognized as addressing the
 * bot), a cache of group names (so a worker can name the place it is working
 * for), and the outbound gap between messages.
 *
 * Which transport carries it — forward, where we dial; reverse, where the
 * implementation dials us — is a deployment detail it hands to
 * {@link OneBotTransport}.
 *
 * @module @super110/source-onebot/source
 */

import type { DeliverReceipt, HistoryEntry, InboundEvent, OutboundMessage, Source, SourceHost, ThreadRef } from '@super110/core'
import { OneBotClient } from './client.ts'
import { forwardEntriesOf, historyEntryOf, normalizeEvent, type OneBotEvent } from './normalize.ts'
import { ReverseOneBotTransport } from './reverse.ts'
import type { OneBotResponse, OneBotTransport, SocketFactory } from './transport.ts'

/** How many of our own message ids to remember for reply detection. */
const OWN_MESSAGE_MEMORY = 512
/** How long a group name lookup is trusted. */
const GROUP_NAME_TTL_MS = 10 * 60 * 1000
/** Milliseconds to wait between two outbound messages. */
const DEFAULT_MIN_SEND_INTERVAL = 800

/**
 * One attachment this source knows how to send.
 *
 * A bare string is a local image path, which is what callers have always
 * passed. A structured entry says which segment type to use, because OneBot
 * cannot tell a report from a screenshot by looking at a path.
 */
export type OneBotAttachment =
  | string
  | { readonly kind: 'image'; readonly path: string }
  | { readonly kind: 'file'; readonly path: string; readonly name?: string }

/**
 * An outbound message as this source reads it.
 *
 * The core's `attachments` is a list of paths; this widening is local because
 * only a platform can know that a path is a document rather than a picture.
 */
export type OneBotOutboundMessage = Omit<OutboundMessage, 'attachments'> & {
  readonly attachments?: readonly OneBotAttachment[]
}

/** Where a reverse transport listens. */
export interface ReverseEndpoint {
  readonly host: string
  readonly port: number
  readonly path: string
}

export interface OneBotSourceOptions {
  readonly instance: string
  /** Forward mode: the implementation's endpoint. Reverse mode: only used in logs. */
  readonly endpoint: string
  readonly token: string
  readonly selfId: string
  readonly reconnectDelayMs: number
  readonly requestTimeoutMs: number
  readonly minSendIntervalMs?: number
  readonly socketFactory?: SocketFactory
  /** `forward` dials `endpoint`; `reverse` listens on {@link ReverseEndpoint}. */
  readonly mode?: 'forward' | 'reverse'
  readonly reverse?: ReverseEndpoint
}

export class OneBotSource implements Source {
  readonly kind = 'onebot'
  readonly instance: string
  private readonly transport: OneBotTransport
  private readonly ownMessageIds = new Set<string>()
  private readonly groupNames = new Map<string, { name: string; at: number }>()
  private sendChain: Promise<void> = Promise.resolve()
  private lastSendAt = 0

  constructor(
    private readonly options: OneBotSourceOptions,
    private readonly host: SourceHost,
  ) {
    this.instance = options.instance
    const label = describe(options)
    const onStateChange = (state: 'connecting' | 'open' | 'closed', detail?: string): void => {
      if (state === 'open') this.host.log('info', 'connected to ' + label)
      else if (state === 'closed') this.host.log('warn', 'connection closed' + (detail === undefined ? '' : ': ' + detail))
    }
    const onEvent = (event: Record<string, unknown>): void => {
      void this.dispatch(event as OneBotEvent)
    }

    if (options.mode === 'reverse') {
      const reverse = options.reverse ?? { host: '127.0.0.1', port: 0, path: '/onebot' }
      this.transport = new ReverseOneBotTransport({
        host: reverse.host,
        port: reverse.port,
        path: reverse.path,
        token: options.token,
        requestTimeoutMs: options.requestTimeoutMs,
        onEvent,
        onStateChange,
      })
      return
    }

    this.transport = new OneBotClient({
      endpoint: options.endpoint,
      token: options.token,
      requestTimeoutMs: options.requestTimeoutMs,
      reconnectDelayMs: options.reconnectDelayMs,
      ...(options.socketFactory === undefined ? {} : { socketFactory: options.socketFactory }),
      onEvent,
      onStateChange,
    })
  }

  /** The port actually bound in reverse mode; undefined while forwarding. */
  get port(): number | undefined {
    return this.transport.port
  }

  async start(): Promise<void> {
    await this.transport.connect()
  }

  async stop(): Promise<void> {
    await this.transport.close()
  }

  /**
   * Deliver one message into one of this source's threads.
   *
   * @throws when the thread belongs to another source — a cross-platform reply
   *   must fail here rather than land somewhere surprising.
   */
  async deliver(thread: ThreadRef, message: OneBotOutboundMessage): Promise<DeliverReceipt> {
    if (thread.source !== this.kind || thread.instance !== this.instance) {
      throw new Error(`onebot/${this.instance}: refusing to deliver to a "${thread.source}/${thread.instance}" thread`)
    }
    const text = message.text ?? ''
    const attachments = message.attachments ?? []
    // Text first, then attachments, so a reader sees the sentence before the
    // picture it refers to.
    const segments: { type: string; data: Record<string, unknown> }[] =
      text === '' ? [] : [{ type: 'text', data: { text } }]
    for (const attachment of attachments) segments.push(toSegment(attachment))
    if (segments.length === 0) throw new Error('onebot: refusing to deliver an empty message')

    const params =
      thread.channel === 'group'
        ? { group_id: Number(thread.channelId), message: segments }
        : { user_id: Number(thread.channelId), message: segments }

    const response = await this.throttle(() => this.transport.call(thread.channel === 'group' ? 'send_group_msg' : 'send_private_msg', params))
    if (response.retcode !== 0) {
      throw new Error(`onebot: send failed (${response.retcode}): ${response.wording ?? response.status}`)
    }
    const messageId = extractMessageId(response)
    if (messageId !== undefined) this.rememberOwnMessage(messageId)
    return { thread, ...(messageId === undefined ? {} : { messageId }) }
  }

  /**
   * Read one message back by id.
   *
   * A reply segment carries only the id, so this is the only way a quote
   * becomes readable. `get_msg` answers for anything the implementation still
   * holds; a refusal is `undefined`, not an error, because the caller has a
   * sentence for that and the person's own message must still go through.
   *
   * @param thread - conversation the message belongs to (unused: ids are global).
   * @param messageId - platform id from the reply segment.
   * @returns the message, or undefined when the platform will not give it up.
   */
  async message(_thread: ThreadRef, messageId: string): Promise<HistoryEntry | undefined> {
    const response = await this.transport.call('get_msg', { message_id: Number(messageId) })
    if (response.retcode !== 0 || response.data === undefined) return undefined
    return historyEntryOf(response.data as unknown as OneBotEvent, this.options.selfId)
  }

  /**
   * Read back the last few messages of one conversation.
   *
   * A refusal is an empty list rather than an error: the lead-up makes an
   * answer better, and its absence must never make the answer impossible.
   *
   * @param thread - the conversation to read.
   * @param limit - the most messages to return.
   * @returns messages oldest first.
   */
  async history(thread: ThreadRef, limit: number): Promise<readonly HistoryEntry[]> {
    const group = thread.channel === 'group'
    const response = await this.transport.call(
      group ? 'get_group_msg_history' : 'get_friend_msg_history',
      group
        ? { group_id: Number(thread.channelId), count: limit }
        : { user_id: Number(thread.channelId), count: limit },
    )
    if (response.retcode !== 0) return []
    const messages = (response.data as { messages?: unknown } | undefined)?.messages
    if (!Array.isArray(messages)) return []
    return messages
      .map((entry) => historyEntryOf(entry as unknown as OneBotEvent, this.options.selfId))
      .filter((entry): entry is HistoryEntry => entry !== undefined)
  }

  /**
   * Expand one merged-forward chat record.
   *
   * @param thread - conversation the record was posted in (unused: ids are global).
   * @param forwardId - id carried by the forward element.
   * @returns the contained messages, oldest first; empty when unavailable.
   */
  async forward(_thread: ThreadRef, forwardId: string): Promise<readonly HistoryEntry[]> {
    const response = await this.transport.call('get_forward_msg', { id: forwardId })
    if (response.retcode !== 0) return []
    return forwardEntriesOf(response.data, this.options.selfId)
  }

  /** Serialize sends with a minimum gap, because OneBot implementations rate-limit. */
  private throttle<T>(run: () => Promise<T>): Promise<T> {
    const minInterval = this.options.minSendIntervalMs ?? DEFAULT_MIN_SEND_INTERVAL
    const result = this.sendChain.then(async () => {
      const wait = this.lastSendAt + minInterval - Date.now()
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait))
      try {
        return await run()
      } finally {
        this.lastSendAt = Date.now()
      }
    })
    this.sendChain = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }

  private async dispatch(event: OneBotEvent): Promise<void> {
    try {
      const groupName = await this.groupNameOf(event)
      const normalized: InboundEvent | undefined = normalizeEvent(event, {
        instance: this.instance,
        ownMessageIds: this.ownMessageIds,
        ...(groupName === undefined ? {} : { groupName }),
      })
      if (!normalized) return
      await this.host.ingest(normalized)
    } catch (error) {
      this.host.log('error', 'failed to handle an event', error)
    }
  }

  /** Look up and cache a group's own name; a failure is not worth a retry loop. */
  private async groupNameOf(event: OneBotEvent): Promise<string | undefined> {
    if (event.message_type !== 'group') return undefined
    const groupId = event.group_id
    if (groupId === undefined) return undefined
    const key = String(groupId)
    const cached = this.groupNames.get(key)
    if (cached && Date.now() - cached.at < GROUP_NAME_TTL_MS) return cached.name
    try {
      const response = await this.transport.call('get_group_info', { group_id: Number(key), no_cache: false })
      const data = response.data as { group_name?: string } | undefined
      const name = data?.group_name
      if (typeof name === 'string' && name !== '') {
        this.groupNames.set(key, { name, at: Date.now() })
        return name
      }
    } catch {
      // A missing group name only costs the worker a label.
    }
    return undefined
  }

  private rememberOwnMessage(id: string): void {
    this.ownMessageIds.add(id)
    if (this.ownMessageIds.size > OWN_MESSAGE_MEMORY) {
      const oldest = this.ownMessageIds.values().next()
      if (oldest.done !== true) this.ownMessageIds.delete(oldest.value)
    }
  }
}

/** Turn one attachment into the OneBot segment that carries it. */
function toSegment(attachment: OneBotAttachment): { type: string; data: Record<string, unknown> } {
  if (typeof attachment === 'string') {
    // A local path is what OneBot implementations accept for `file`; passing a
    // URL here would only work on some of them.
    return { type: 'image', data: { file: attachment } }
  }
  if (attachment.kind === 'file') {
    return {
      type: 'file',
      data: { file: attachment.path, ...(attachment.name === undefined ? {} : { name: attachment.name }) },
    }
  }
  return { type: 'image', data: { file: attachment.path } }
}

/** How a transport's endpoint reads in a log line. */
function describe(options: OneBotSourceOptions): string {
  if (options.mode !== 'reverse') return options.endpoint
  const reverse = options.reverse ?? { host: '127.0.0.1', port: 0, path: '/onebot' }
  return `ws://${reverse.host}:${reverse.port}${reverse.path}`
}

/** Pull the sent message id out of an OneBot send response. */
export function extractMessageId(response: OneBotResponse): string | undefined {
  const data = response.data
  if (typeof data === 'object' && data !== null) {
    const id = (data as { message_id?: unknown }).message_id
    if (typeof id === 'number' || typeof id === 'string') return String(id)
  }
  if (typeof data === 'number' || typeof data === 'string') return String(data)
  return undefined
}
