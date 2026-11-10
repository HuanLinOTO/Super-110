/**
 * The Matrix source: one configured bot account, seen through the core contract.
 *
 * It owns four pieces of platform state and nothing else: the `/sync` loop, who
 * it is (a mention has to be recognized), the room names and member names the
 * homeserver has reported, and which rooms are two-person chats. That last one is
 * not a cache — Matrix marks a direct room only in the account's `m.direct` data,
 * so the copy held here is the only answer this process has.
 *
 * @module @super110/adaptor-matrix/source
 */

import { basename } from 'node:path'
import { readFile } from 'node:fs/promises'
import { RecentTraffic } from '@super110/core'
import type {
  DeliverReceipt,
  HistoryEntry,
  InboundEvent,
  OutboundAttachmentRef,
  OutboundMessage,
  Source,
  SourceHost,
  SourceStatus,
  ThreadRef,
} from '@super110/core'
import { MatrixApi, MatrixError } from './api.ts'
import {
  historyEntryOf,
  localpartOf,
  MATRIX_KIND,
  normalizeEvent,
  quotedEventIdOf,
  type MatrixSelf,
} from './normalize.ts'
import { MatrixPoller, type SyncPhase } from './poller.ts'
import type { MatrixDirectMap, MatrixEvent, MatrixJoinedRoom, MatrixSyncResponse } from './wire.ts'

/** How many room/member names to remember before the oldest is forgotten. */
const NAME_MEMORY = 512
/** How many recent event senders to keep, so a reply needs no round trip. */
const EVENT_MEMORY = 512
/** Dropped when nothing says otherwise: Synapse answers a message burst with M_LIMIT_EXCEEDED. */
const DEFAULT_MIN_SEND_INTERVAL = 500
/**
 * Characters per message.
 *
 * Matrix has no per-message character limit, only a per-event *byte* limit a
 * homeserver picks (64 KiB on Synapse). One 64 KiB wall of text is also
 * unreadable in every client, so a long reply is cut where a reader tolerates it
 * and the conclusion still arrives.
 */
const MAX_TEXT_CHARS = 8000

export interface MatrixSourceOptions {
  readonly instance: string
  /** Client-Server API base, e.g. `https://matrix.example.org`. */
  readonly homeserverUrl: string
  /** Long-lived token; empty when the bot logs in with a password instead. */
  readonly accessToken: string
  /** Account used for the password login, when no token was configured. */
  readonly userId: string
  readonly password: string
  readonly pollTimeoutMs: number
  readonly reconnectDelayMs: number
  readonly requestTimeoutMs: number
  readonly minSendIntervalMs?: number
  /** Injected so a fake homeserver can stand in for Matrix in tests. */
  readonly fetch?: typeof globalThis.fetch
}

export class MatrixSource implements Source {
  readonly kind = MATRIX_KIND
  readonly instance: string
  private readonly api: MatrixApi
  private readonly poller: MatrixPoller
  private readonly roomNames = new Map<string, string>()
  private readonly memberNames = new Map<string, string>()
  /** Room ids the account's `m.direct` data names as two-person chats. */
  private readonly directRooms = new Set<string>()
  /** Sender of every event seen recently, keyed by event id, for reply detection. */
  private readonly recentSenders = new Map<string, string>()
  private readonly inbound = new RecentTraffic()
  private readonly outbound = new RecentTraffic()
  private self: MatrixSelf = { id: '', name: '' }
  private avatar: string | undefined
  private link: SourceStatus['link'] = 'down'
  private detail: string | undefined
  private sendChain: Promise<void> = Promise.resolve()
  private lastSendAt = 0
  private txn = 0

  constructor(
    private readonly options: MatrixSourceOptions,
    private readonly host: SourceHost,
  ) {
    this.instance = options.instance
    this.api = new MatrixApi({
      homeserverUrl: options.homeserverUrl,
      accessToken: options.accessToken,
      requestTimeoutMs: options.requestTimeoutMs,
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    })
    this.poller = new MatrixPoller({
      api: this.api,
      pollTimeoutMs: options.pollTimeoutMs,
      reconnectDelayMs: options.reconnectDelayMs,
      onSync: (response, phase) => this.handleSync(response, phase),
      onError: (error) => {
        this.link = 'down'
        this.detail = error instanceof Error ? error.message : 'sync failed'
        this.host.log('warn', 'sync failed', error)
      },
    })
  }

  /**
   * Where this bot stands, and what has moved through it lately.
   *
   * `self` stays absent until the homeserver has confirmed who the token belongs
   * to: a card claiming an id it has not confirmed is a card that lies exactly
   * when something is wrong.
   */
  status(): SourceStatus {
    return {
      link: this.link,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
      inboundPerMinute: this.inbound.perMinute(),
      outboundPerMinute: this.outbound.perMinute(),
      ...(this.self.id === ''
        ? {}
        : { self: { id: this.self.id, name: this.self.name, ...(this.avatar === undefined ? {} : { avatar: this.avatar }) } }),
      endpoint: this.options.homeserverUrl,
    }
  }

  async start(): Promise<void> {
    await this.signIn()
    this.link = 'connecting'
    this.detail = undefined
    await this.poller.start()
    this.link = 'up'
    this.host.log('info', 'syncing ' + this.options.homeserverUrl + ' as ' + this.self.name)
  }

  async stop(): Promise<void> {
    await this.poller.stop()
    this.link = 'down'
    this.detail = 'stopped'
  }

  /**
   * Deliver one message into one of this source's rooms.
   *
   * Text first, then attachments, so a reader sees the sentence before the
   * picture it refers to. Every chunk is its own event, because a Matrix message
   * cannot carry a second one.
   *
   * @throws when the thread belongs to another source — a cross-platform reply
   *   must fail here rather than land somewhere surprising.
   */
  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    if (thread.source !== this.kind || thread.instance !== this.instance) {
      throw new Error(`matrix/${this.instance}: refusing to deliver to a "${thread.source}/${thread.instance}" thread`)
    }
    const text = message.text ?? ''
    const attachments = message.attachments ?? []
    const chunks = text.trim() === '' ? [] : splitText(text)
    if (chunks.length === 0 && attachments.length === 0) {
      throw new Error('matrix: refusing to deliver an empty message')
    }

    let firstId: string | undefined
    for (const chunk of chunks) {
      const eventId = await this.throttle(() => this.sendText(thread.channelId, chunk))
      firstId ??= eventId
      this.outbound.hit()
    }
    for (const attachment of attachments) {
      const eventId = await this.throttle(() => this.sendAttachment(thread.channelId, attachment))
      firstId ??= eventId
      this.outbound.hit()
    }
    return {
      thread,
      ...(firstId === undefined || firstId === '' ? {} : { messageId: firstId }),
    }
  }

  /**
   * Read one message back by id.
   *
   * Matrix gives a reply relation that carries only an event id, so answering
   * "what did they answer" needs exactly this call. A message the homeserver will
   * not give up (a redaction, a room this account left) is undefined rather than
   * an error: "quoted something I cannot read" is the honest answer.
   *
   * @param thread - the room the message belongs to.
   * @param messageId - the quoted event id.
   */
  async message(thread: ThreadRef, messageId: string): Promise<HistoryEntry | undefined> {
    try {
      const event = await this.api.event(thread.channelId, messageId)
      return historyEntryOf(event)
    } catch (error) {
      // 403/404 mean "this account may not read that": an answer, not a fault. A
      // timeout or a 5xx is an outage, and the core should see it in the log.
      if (error instanceof MatrixError && (error.status === 404 || error.status === 403)) return undefined
      throw error
    }
  }

  /**
   * Read back the last few messages of one room.
   *
   * `/messages?dir=b` answers newest first; the core wants oldest first, so the
   * page is reversed here. Events that are not messages — memberships, reactions,
   * edits — are dropped, because the core is building a conversation.
   *
   * @param thread - the room to read.
   * @param limit - the most messages to return.
   */
  async history(thread: ThreadRef, limit: number): Promise<readonly HistoryEntry[]> {
    const page = await this.api.messages(thread.channelId, limit)
    const events = (page.chunk ?? []).filter((event) => event.type === 'm.room.message' && event.event_id !== undefined)
    return events
      .map((event) => historyEntryOf(event))
      .filter((entry) => entry.text !== '' || entry.attachments.length > 0)
      .reverse()
      .slice(-Math.max(1, limit))
  }

  // No forward(): Matrix has no merged-forward element. A forward is either a
  // normal message or an `m.room.message` with `m.forwarded` metadata, and
  // neither carries a hidden bundle of other messages — there is nothing to
  // expand, so the kernel says so out loud instead of this class pretending.

  /** Resolve credentials, then ask the homeserver who we are. */
  private async signIn(): Promise<void> {
    if (this.api.accessToken === '') {
      await this.api.login(this.options.userId, this.options.password)
    }
    try {
      const me = await this.api.whoami()
      const id = me.user_id ?? this.options.userId
      this.self = { id, name: localpartOf(id) === '' ? id : localpartOf(id) }
    } catch (error) {
      // Without an id, an @ can never be recognized and the bot would answer only
      // what it is quoted on. Loud, because this is a misconfiguration.
      this.host.log('warn', 'whoami failed; mentions will not be recognized', error)
    }
    if (this.self.id === '') return
    try {
      const profile = await this.api.profile(this.self.id)
      if (profile.displayname !== undefined && profile.displayname !== '') {
        this.self = { id: this.self.id, name: profile.displayname }
      }
      if (profile.avatar_url !== undefined && profile.avatar_url !== '') this.avatar = profile.avatar_url
    } catch {
      // A private profile only costs the health card its picture.
    }
    try {
      this.learnDirect(await this.api.directRooms(this.self.id))
    } catch {
      // Without m.direct every room reads as a group; a private question then
      // still arrives, it just needs the mention like any other room.
    }
  }

  /** Learn what one sync answer says about rooms, then hand over its traffic. */
  private async handleSync(response: MatrixSyncResponse, phase: SyncPhase): Promise<void> {
    for (const [roomId, room] of Object.entries(response.rooms?.join ?? {})) {
      this.learnRoom(roomId, room)
      if (phase === 'initial') continue
      for (const event of room.timeline?.events ?? []) await this.handleEvent(event)
    }
    // m.direct can also change mid-session, when a client promotes a room.
    for (const event of response.account_data?.events ?? []) {
      if (event.type === 'm.direct') this.learnDirect((event.content ?? {}) as MatrixDirectMap)
    }
    if (phase === 'live') this.link = 'up'
  }

  /** Take the names a room's state and timeline carry, and nothing else. */
  private learnRoom(roomId: string, room: MatrixJoinedRoom): void {
    const events = [...(room.state?.events ?? []), ...(room.timeline?.events ?? [])]
    for (const event of events) {
      if (event.type === 'm.room.name' && event.state_key === '') {
        const name = (event.content as { name?: unknown } | undefined)?.name
        if (typeof name === 'string' && name !== '') this.remember(this.roomNames, roomId, name)
      } else if (event.type === 'm.room.member' && typeof event.state_key === 'string') {
        const displayname = (event.content as { displayname?: unknown } | undefined)?.displayname
        if (typeof displayname === 'string' && displayname !== '') {
          this.remember(this.memberNames, event.state_key, displayname)
        }
      }
    }
  }

  /** Remember which rooms the account's `m.direct` data calls two-person chats. */
  private learnDirect(map: MatrixDirectMap): void {
    for (const roomIds of Object.values(map)) {
      for (const roomId of roomIds) this.directRooms.add(roomId)
    }
  }

  private async handleEvent(event: MatrixEvent): Promise<void> {
    // Counted before anything can drop it: this is what the link carried, not
    // what was worth answering.
    this.inbound.hit()
    const id = event.event_id
    const sender = event.sender
    if (id !== undefined && sender !== undefined) this.remember(this.recentSenders, id, sender, EVENT_MEMORY)
    if (event.type !== 'm.room.message') return
    const roomId = event.room_id ?? ''
    const quoted = quotedEventIdOf(event)
    const quotedFromSelf = quoted === undefined ? undefined : await this.senderOf(roomId, quoted)
    const normalized: InboundEvent | undefined = normalizeEvent(event, {
      instance: this.instance,
      self: this.self,
      direct: this.directRooms.has(roomId),
      ...(this.roomNames.get(roomId) === undefined ? {} : { roomName: this.roomNames.get(roomId) as string }),
      ...(sender === undefined || this.memberNames.get(sender) === undefined
        ? {}
        : { senderName: this.memberNames.get(sender) as string }),
      ...(quotedFromSelf === undefined ? {} : { quotedFromSelf: quotedFromSelf === this.self.id }),
    })
    if (normalized === undefined) return
    await this.host.ingest(normalized)
  }

  /**
   * Who sent one event: the recent-sender memory first, one lookup after that.
   *
   * The memory answers for anything said since the bot started listening; a reply
   * to something older costs one request, and that is the only way to know
   * whether the bot was the one being answered.
   */
  private async senderOf(roomId: string, eventId: string): Promise<string | undefined> {
    const known = this.recentSenders.get(eventId)
    if (known !== undefined) return known
    try {
      const event = await this.api.event(roomId, eventId)
      if (event.sender === undefined) return undefined
      this.remember(this.recentSenders, eventId, event.sender, EVENT_MEMORY)
      return event.sender
    } catch {
      // A quote this account cannot read simply does not count as addressing it,
      // and an unreadable one is remembered as such: a room full of people
      // quoting each other must not cost one request per message.
      this.remember(this.recentSenders, eventId, '', EVENT_MEMORY)
      return undefined
    }
  }

  /** Keep one bounded map entry, evicting the oldest once the bound is reached. */
  private remember(map: Map<string, string>, key: string, value: string, bound = NAME_MEMORY): void {
    if (map.size >= bound) {
      const oldest = map.keys().next()
      if (oldest.done !== true) map.delete(oldest.value)
    }
    map.set(key, value)
  }

  private async sendText(roomId: string, body: string): Promise<string> {
    return this.api.sendMessage(this.targetOf(roomId), { msgtype: 'm.text', body })
  }

  /**
   * Send one attachment: upload the bytes, then send the media event.
   *
   * Matrix has no "attach this path" call — a room message can only refer to an
   * `mxc://` URI — so every attachment is one upload plus one message. A remote
   * URL is fetched here for the same reason: the homeserver will not fetch it,
   * and a message pointing at an mxc it does not have is a broken picture.
   */
  private async sendAttachment(roomId: string, attachment: OutboundAttachmentRef): Promise<string> {
    const resolved = typeof attachment === 'string' ? { kind: 'image' as const, path: attachment } : attachment
    const name = resolved.name ?? basename(resolved.path)
    const bytes = /^https?:\/\//i.test(resolved.path)
      ? await this.api.download(resolved.path)
      : new Uint8Array(await readFile(resolved.path))
    const url = await this.api.upload(bytes, name)
    const msgtype =
      resolved.kind === 'image' ? 'm.image' : 'm.file'
    return this.api.sendMessage(this.targetOf(roomId), {
      msgtype,
      body: name,
      filename: name,
      url,
      info: { size: bytes.length },
    })
  }

  /** One message's addressing, with a transaction id the homeserver can de-duplicate. */
  private targetOf(roomId: string): { roomId: string; txnId: string } {
    this.txn += 1
    return { roomId, txnId: 'super110-' + String(Date.now()) + '-' + String(this.txn) }
  }

  /** Serialize sends with a minimum gap, because Synapse counts them per account. */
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
}

/**
 * Cut a long reply into messages a client can still read.
 *
 * A homeserver refuses an event over its byte limit (M_TOO_LARGE) and a client
 * renders one 64 KiB paragraph as a wall nobody scrolls, so a long answer goes out
 * in pieces that break where a reader tolerates one.
 *
 * @param text - the whole reply.
 * @returns the chunks, in order.
 */
export function splitText(text: string): string[] {
  if (text === '') return []
  if (text.length <= MAX_TEXT_CHARS) return [text]
  const out: string[] = []
  let rest = text
  while (rest.length > MAX_TEXT_CHARS) {
    const window = rest.slice(0, MAX_TEXT_CHARS)
    const newline = window.lastIndexOf('\n')
    const at = newline > MAX_TEXT_CHARS / 2 ? newline : MAX_TEXT_CHARS
    out.push(rest.slice(0, at))
    rest = rest.slice(at).replace(/^\n+/, '')
  }
  if (rest !== '') out.push(rest)
  return out
}
