/**
 * The shared inbound path: one pushed event in, one {@link InboundEvent} out.
 *
 * Both transports end here. The callback endpoint parses HTTP and then hands
 * over a payload; the long connection lets the vendor SDK parse WebSocket frames
 * and then hands over an event body. Everything between those two hand-offs —
 * counting the traffic, remembering the message so a later quote can be read
 * back, normalizing, reporting upward — is identical, and running it twice is
 * how two transports drift into answering the same message differently.
 *
 * @module @super110/adaptor-feishu/inbound
 */

import type { HistoryEntry, InboundEvent } from '@super110/core'
import { historyEntryOfEvent, normalizeEvent, type FeishuSelf } from './normalize.ts'
import type { FeishuEventPayload, FeishuMessageEvent } from './wire.ts'

/** The one event type either transport is asked to deliver. */
export const MESSAGE_EVENT = 'im.message.receive_v1'

export interface FeishuInboundOptions {
  readonly instance: string
  /** Read on every event, because who the bot is is learned after the first one. */
  readonly self: () => FeishuSelf
  /** Whether one of this process's own messages carries this id. */
  readonly isOwnMessage: (messageId: string) => boolean
  /** Keeps a received message so a quote of it needs no round trip. */
  readonly rememberSeen: (entry: HistoryEntry) => void
  /** Counts one event on the link, before anything can drop it. */
  readonly onTraffic: () => void
  /** Hands the normalized event to the core. */
  readonly ingest: (event: InboundEvent) => Promise<void>
}

export class FeishuInbound {
  constructor(private readonly options: FeishuInboundOptions) {}

  /**
   * Accept one payload exactly as the HTTP callback carries it.
   *
   * @param payload - a v2 push the callback has already trusted.
   */
  async accept(payload: FeishuEventPayload): Promise<void> {
    // Counted before anything can drop it: this is what the link carried, not
    // what turned out to be worth answering.
    this.options.onTraffic()
    const message = payload.event?.message
    if (message !== undefined) {
      // Kept before the admission decision: a quote inside a message that turns
      // out to be ambient is still worth having when somebody else quotes it.
      const senderId = payload.event?.sender?.sender_id?.open_id ?? ''
      this.options.rememberSeen(historyEntryOfEvent(message, { id: senderId, name: senderId }))
    }
    const normalized: InboundEvent | undefined = normalizeEvent(payload, {
      instance: this.options.instance,
      self: this.options.self(),
      isOwnMessage: this.options.isOwnMessage,
    })
    if (normalized === undefined) return
    await this.options.ingest(normalized)
  }

  /**
   * Accept one event body the long connection has already dispatched by type.
   *
   * The SDK hands over the event level, with the header fields flattened onto
   * the same object. The header is rebuilt here rather than teaching the
   * normalizer a second input shape: one normalizer reading one shape is what
   * keeps the two transports from disagreeing about the same message.
   *
   * @param event - the `im.message.receive_v1` body.
   */
  async acceptDispatched(event: FeishuMessageEvent): Promise<void> {
    await this.accept({ header: { event_type: MESSAGE_EVENT }, event })
  }
}
