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
 * @module @super110/adaptor-onebot/source
 */

import { readFile } from 'node:fs/promises'
import type { DeliverReceipt, HistoryEntry, InboundEvent, OutboundMessage, Source, SourceHost, SourceStatus, ThreadRef } from '@super110/core'
import { RecentTraffic } from '@super110/core'
import { sendsOutbound } from './actions.ts'
import { OneBotClient } from './client.ts'
import { forwardEntriesOf, historyEntryOf, normalizeEvent, type OneBotEvent } from './normalize.ts'
import { ReverseOneBotTransport } from './reverse.ts'
import type { OneBotResponse, OneBotTransport, SocketFactory } from './transport.ts'
import { errorMessage } from '@super110/core'

/** How many of our own message ids to remember for reply detection. */
const OWN_MESSAGE_MEMORY = 512
/** How long a group name lookup is trusted. */
const GROUP_NAME_TTL_MS = 10 * 60 * 1000
/** Milliseconds to wait between two outbound messages. */
const DEFAULT_MIN_SEND_INTERVAL = 800
/** The avatar a QQ number publishes; the platform has no better one to offer. */
function avatarOf(id: string): string | undefined {
  return /^\d+$/.test(id) ? 'https://q1.qlogo.cn/g?b=qq&nk=' + id + '&s=100' : undefined
}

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

/**
 * One file as the group's own 群文件 panel lists it.
 *
 * `id` is the platform's handle, kept because a list that cannot be acted on is
 * only half an answer — but nothing here reads the bytes.
 */
export interface GroupFileEntry {
  readonly id: string
  readonly name: string
  readonly bytes: number
  /** Epoch milliseconds, when the implementation reported one. */
  readonly uploadedAt?: number
  readonly uploaderId?: string
  readonly uploaderName?: string
  readonly downloads?: number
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
  private readonly inbound = new RecentTraffic()
  private readonly outbound = new RecentTraffic()
  private link: SourceStatus['link'] = 'down'
  private detail: string | undefined
  private self: NonNullable<SourceStatus['self']>
  private sendChain: Promise<void> = Promise.resolve()
  private lastSendAt = 0

  constructor(
    private readonly options: OneBotSourceOptions,
    private readonly host: SourceHost,
  ) {
    this.instance = options.instance
    // The configured id is the fallback identity: it is known before the first
    // packet, and a card that says nothing until the platform answers is a card
    // that is blank exactly when something is wrong.
    const avatar = avatarOf(options.selfId)
    this.self = { id: options.selfId, name: options.selfId, ...(avatar === undefined ? {} : { avatar }) }
    const label = describe(options)
    const onStateChange = (state: 'connecting' | 'open' | 'closed', detail?: string): void => {
      this.link = state === 'open' ? 'up' : state === 'connecting' ? 'connecting' : 'down'
      this.detail = state === 'closed' ? detail : undefined
      if (state === 'open') {
        this.host.log('info', 'connected to ' + label)
        void this.loadSelf()
      } else if (state === 'closed') {
        this.host.log('warn', 'connection closed' + (detail === undefined ? '' : ': ' + detail))
      }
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

  /**
   * Where this connection stands, and what has moved through it lately.
   *
   * @returns the link state, the last minute's traffic, and the bot's identity.
   */
  status(): SourceStatus {
    return {
      link: this.link,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      inboundPerMinute: this.inbound.perMinute(),
      outboundPerMinute: this.outbound.perMinute(),
      self: this.self,
      endpoint: describe(this.options),
    }
  }

  /** Ask the platform who we are; a refusal leaves the configured id in place. */
  private async loadSelf(): Promise<void> {
    try {
      const response = await this.transport.call('get_login_info', {})
      const data = response.data as { user_id?: unknown; nickname?: unknown } | undefined
      const id = typeof data?.user_id === 'string' || typeof data?.user_id === 'number'
        ? String(data.user_id)
        : this.self.id
      const name = typeof data?.nickname === 'string' && data.nickname !== '' ? data.nickname : this.self.name
      const avatar = avatarOf(id)
      this.self = { id, name, ...(avatar === undefined ? {} : { avatar }) }
    } catch {
      // A missing nickname only costs the card a label.
    }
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
    segments.push(...(await Promise.all(attachments.map(toSegment))))
    if (segments.length === 0) throw new Error('onebot: refusing to deliver an empty message')

    const params =
      thread.channel === 'group'
        ? { group_id: Number(thread.channelId), message: segments }
        : { user_id: Number(thread.channelId), message: segments }

    const response = await this.throttle(() => this.transport.call(thread.channel === 'group' ? 'send_group_msg' : 'send_private_msg', params))
    if (response.retcode !== 0) {
      throw new Error(`onebot: send failed (${response.retcode}): ${response.wording ?? response.status}`)
    }
    this.outbound.hit()
    const messageId = extractMessageId(response)
    if (messageId !== undefined) this.rememberOwnMessage(messageId)
    return { thread, ...(messageId === undefined ? {} : { messageId }) }
  }

  /**
   * Send one arbitrary action to the implementation.
   *
   * The gateway the platform-shaped tools are built on: `get_*` reads, `set_*`
   * writes, and whatever else the implementation answers. It belongs here
   * rather than in a tool because two things only this class knows apply to it:
   * an outbound message waits behind {@link throttle} like every other one, and
   * a message this call produced has to be remembered as our own — otherwise a
   * reply to it reads as somebody talking to the bot.
   *
   * @param action - OneBot action name, e.g. `set_group_ban`.
   * @param params - the action's own parameters, passed through as given except
   *   for local file paths inside message segments, which are inlined.
   * @returns the response envelope; a non-zero `retcode` is an answer, not a fault.
   */
  async call(action: string, params: Record<string, unknown> = {}): Promise<OneBotResponse> {
    const outbound = sendsOutbound(action)
    const resolved = await inlineFiles(params)
    const response = outbound
      ? await this.throttle(() => this.transport.call(action, resolved))
      : await this.transport.call(action, resolved)
    if (!outbound || response.retcode !== 0) return response
    this.outbound.hit()
    // Only a send's id is ours. `get_msg` also answers with a message_id, and
    // remembering that one would make somebody else's quote look like our own.
    const messageId = extractMessageId(response)
    if (messageId !== undefined) this.rememberOwnMessage(messageId)
    return response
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

  /**
   * List the files one group has shared.
   *
   * A read, not a send: no throttle, because flood control is about what the
   * group sees and a query shows up nowhere. A refusal throws, so the tool can
   * tell "this group has no files" from "this implementation would not say".
   *
   * @param groupId - the group whose 群文件 to list.
   * @returns the entries at the root of that list, order as the platform gave it.
   */
  async groupFiles(groupId: string): Promise<readonly GroupFileEntry[]> {
    const response = await this.transport.call('get_group_root_files', { group_id: Number(groupId) })
    if (response.retcode !== 0) {
      throw new Error(`onebot: get_group_root_files failed (${response.retcode}): ${response.wording ?? response.status}`)
    }
    const files = (response.data as { files?: unknown } | undefined)?.files
    if (!Array.isArray(files)) return []
    return files
      .map((raw) => groupFileOf(raw))
      .filter((entry): entry is GroupFileEntry => entry !== undefined)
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
      // Counted before anything can drop it: this is what the link carried, not
      // what was worth answering.
      this.inbound.hit()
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

/**
 * How many bytes of a local file may be inlined into one action.
 *
 * Ten megabytes is a photograph, not a video, and keeps the JSON action inside
 * what a WebSocket frame carries once base64 has inflated it by a third.
 */
export const MAX_INLINE_BYTES = 10 * 1024 * 1024

/** A value OneBot can resolve itself, without this process's filesystem. */
const RESOLVABLE = /^(?:https?|base64):\/\//i

/**
 * Turn what a caller named into a `file` value the other side can actually open.
 *
 * A local path is not an address off this process. NapCat runs in its own
 * container, so what it receives is a path in a filesystem it never mounted —
 * the failure is a stack trace on its side and nothing at all in the group:
 *
 *   文件处理失败 识别URL失败, uri= /srv/super110-dsh/super110/cards/card-1794570187063-p4km7n.png
 *
 * Encoding the bytes is the one address both sides agree on. A caller that
 * already has a URL should pass it: it costs no frame and no memory here.
 *
 * @param path - a URL OneBot can fetch, or a path this process can read.
 * @returns the `file` value.
 */
async function payloadOf(path: string): Promise<string> {
  if (RESOLVABLE.test(path)) return path
  const bytes = await readFile(path).catch((error: unknown) => {
    throw new Error(
      'onebot: cannot read ' + path + ' for upload (' + errorMessage(error) + ')',
    )
  })
  if (bytes.byteLength > MAX_INLINE_BYTES) {
    throw new Error(
      'onebot: ' + path + ' is ' + (bytes.byteLength / 1024 / 1024).toFixed(1) + ' MB, over the ' +
        String(MAX_INLINE_BYTES / 1024 / 1024) + ' MB one message may inline; pass a URL instead',
    )
  }
  return 'base64://' + bytes.toString('base64')
}

/** Segment types whose `data.file` names a file the other side has to open. */
const FILE_SEGMENTS = new Set(['image', 'file', 'record', 'video'])

/** What this process can open and the other side cannot: an absolute path. */
const LOCAL_PATH = /^(?:[a-zA-Z]:[\\/]|[\\/])/

/**
 * Inline the files a hand-built action refers to.
 *
 * `deliver` has done this since the first day it sent a card, for the reason
 * spelled out on {@link payloadOf}; a tool that builds its own segments reopens
 * the same hole, so the substitution happens on the way out of the source
 * rather than in each caller. Values that are not local paths — a URL, an
 * already-inlined `base64://`, a file name the implementation resolves itself —
 * are left exactly as the caller wrote them.
 *
 * @param params - the action parameters as the caller wrote them.
 * @returns the parameters with readable files replaced by their bytes.
 */
async function inlineFiles(params: Record<string, unknown>): Promise<Record<string, unknown>> {
  const message = params['message']
  if (!Array.isArray(message)) return params
  const segments = await Promise.all(message.map(async (segment: unknown) => await inlineSegment(segment)))
  return { ...params, message: segments }
}

/** Inline one message segment's `data.file`, when it is a local path. */
async function inlineSegment(segment: unknown): Promise<unknown> {
  if (typeof segment !== 'object' || segment === null) return segment
  const record = segment as Record<string, unknown>
  const type = record['type']
  const data = record['data']
  if (typeof type !== 'string' || !FILE_SEGMENTS.has(type)) return segment
  if (typeof data !== 'object' || data === null) return segment
  const file = (data as Record<string, unknown>)['file']
  if (typeof file !== 'string' || !LOCAL_PATH.test(file)) return segment
  return { ...record, data: { ...(data as Record<string, unknown>), file: await payloadOf(file) } }
}

/** Turn one attachment into the OneBot segment that carries it. */
async function toSegment(attachment: OneBotAttachment): Promise<{ type: string; data: Record<string, unknown> }> {
  if (typeof attachment === 'string') {
    return { type: 'image', data: { file: await payloadOf(attachment) } }
  }
  if (attachment.kind === 'file') {
    return {
      type: 'file',
      data: {
        file: await payloadOf(attachment.path),
        ...(attachment.name === undefined ? {} : { name: attachment.name }),
      },
    }
  }
  return { type: 'image', data: { file: await payloadOf(attachment.path) } }
}

/** How a transport's endpoint reads in a log line. */
function describe(options: OneBotSourceOptions): string {
  if (options.mode !== 'reverse') return options.endpoint
  const reverse = options.reverse ?? { host: '127.0.0.1', port: 0, path: '/onebot' }
  return `ws://${reverse.host}:${reverse.port}${reverse.path}`
}

/** Read one entry of a `get_group_root_files` answer, or nothing when it is not one. */
function groupFileOf(raw: unknown): GroupFileEntry | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  const name = record['file_name']
  const id = record['file_id']
  if (typeof name !== 'string' || name === '' || typeof id !== 'string') return undefined
  const bytes = Number(record['file_size'])
  // Seconds on the wire, milliseconds in the core: every other timestamp here
  // is epoch ms, and a row that mixes units sorts into the wrong decade.
  const uploadedAt = Number(record['upload_time'])
  const downloads = Number(record['download_times'])
  const uploader = record['uploader']
  const uploaderName = record['uploader_name']
  return {
    id,
    name,
    bytes: Number.isFinite(bytes) && bytes >= 0 ? bytes : 0,
    ...(Number.isFinite(uploadedAt) && uploadedAt > 0 ? { uploadedAt: uploadedAt * 1000 } : {}),
    ...(typeof uploader === 'number' || typeof uploader === 'string' ? { uploaderId: String(uploader) } : {}),
    ...(typeof uploaderName === 'string' && uploaderName !== '' ? { uploaderName } : {}),
    ...(Number.isFinite(downloads) && downloads >= 0 ? { downloads } : {}),
  }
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
