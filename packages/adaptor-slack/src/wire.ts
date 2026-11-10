/**
 * Slack wire shapes, only as far as this adapter actually reads them.
 *
 * The platform sends far more than what is here, and it grows every year;
 * transcribing the documentation would only produce a second copy that rots.
 * A field is here for one reason: something reads it.
 *
 * @module @super110/adaptor-slack/wire
 */

/** The Slack Web API answer envelope: on success the fields sit at the top, with no result wrapper. */
export interface SlackResult {
  readonly ok: boolean
  /** Machine-readable reason on failure, for example `invalid_auth` or `channel_not_found`. */
  readonly error?: string
  /** A sentence when there is something to say despite success, for example a missing optional scope. */
  readonly warning?: string
}

/** The answer to `chat.postMessage`. */
export interface SlackPostedMessage extends SlackResult {
  readonly channel?: string
  /** The message's own id, shaped like `1700000000.000100`. */
  readonly ts?: string
}

/** The answer to `auth.test`: who this bot is. */
export interface SlackIdentity extends SlackResult {
  readonly user_id?: string
  /** Username without the @. */
  readonly user?: string
  readonly team_id?: string
  /** The bot-only id (`B…`), which is what message events carry. */
  readonly bot_id?: string
}

/** The answer to `apps.connections.open`: a one-shot wss address. */
export interface SlackConnection extends SlackResult {
  /** One-shot address, equivalent to a credential; it must never reach a log line. */
  readonly url?: string
}

/** One file carried by a message. Metadata only: the bytes have to be asked for again. */
export interface SlackFile {
  readonly id?: string
  readonly name?: string
  /** MIME type, for example `image/png`. */
  readonly mimetype?: string
  readonly size?: number
  /** Slack's own coarse class, for example `png` or `pdf`. */
  readonly filetype?: string
}

/**
 * One message event.
 *
 * The `app_mention` and `message` event types describe the same message: same
 * `ts`, different `event_id`. That is exactly why the idempotency key can only be
 * channel plus ts, never `event_id`.
 */
export interface SlackMessageEvent {
  /** `message` or `app_mention`. */
  readonly type: string
  /** Who sent it (`U…`). A message posted by a bot may not have this field. */
  readonly user?: string
  /** Bot id (`B…`); its presence means a bot sent it. */
  readonly bot_id?: string
  /** Slack App id (`A…`); app-posted messages carry it. */
  readonly app_id?: string
  /**
   * Subtype. A person posting normally has none; `channel_join`,
   * `message_changed` and friends all say this is not a newly spoken sentence.
   */
  readonly subtype?: string
  readonly text?: string
  /** This message's id, and its sort key. */
  readonly ts: string
  /** The thread root's ts when this is a reply; a root message has no such field. */
  readonly thread_ts?: string
  /** Channel id (`C…` channel, `G…` private channel or group chat, `D…` DM). */
  readonly channel: string
  /** `channel` | `group` | `im` | `mpim`; with it there is no need to guess from the id prefix. */
  readonly channel_type?: string
  readonly files?: readonly SlackFile[]
  /** Its presence means the message was edited, and an edit is not a new question. */
  readonly edited?: { readonly user?: string; readonly ts?: string }
  readonly bot_profile?: { readonly id?: string; readonly name?: string; readonly app_id?: string }
}

/** The callback layer inside an `events_api` envelope. */
export interface SlackEventPayload {
  readonly type?: string
  readonly team_id?: string
  /** The global id Slack gives every event. Each of a message's two event types gets its own, so it is not the idempotency key. */
  readonly event_id?: string
  readonly event?: SlackMessageEvent
  readonly event_time?: number
}

/** The `hello` envelope: the connection is up, and Slack has confirmed it. */
export interface SlackHello {
  readonly type: 'hello'
  readonly num_connections?: number
  readonly connection_info?: { readonly app_id?: string }
}

/** The `events_api` envelope: a real message. It must be acknowledged with its `envelope_id`, or it is redelivered. */
export interface SlackEventsApi {
  readonly type: 'events_api'
  readonly envelope_id: string
  readonly payload?: SlackEventPayload
  readonly accepts_response_payload?: boolean
}

/** The `disconnect` envelope: Slack wants this connection replaced (rolling restart); reconnect. */
export interface SlackDisconnect {
  readonly type: 'disconnect'
  readonly reason?: string
}

/** One frame pushed over Socket Mode. Unknown types are kept as they are, because Slack adds types over time. */
export type SlackEnvelope =
  | SlackHello
  | SlackEventsApi
  | SlackDisconnect
  | { readonly type: string; readonly envelope_id?: string }

/** The answer to `conversations.history`. */
export interface SlackHistory extends SlackResult {
  readonly messages?: readonly SlackMessageEvent[]
  readonly has_more?: boolean
}

/** The answer to `files.getUploadURLExternal`: a pre-signed address plus a file id. */
export interface SlackUploadTicket extends SlackResult {
  readonly upload_url?: string
  readonly file_id?: string
}
