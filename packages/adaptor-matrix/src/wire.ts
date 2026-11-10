/**
 * Matrix Client-Server API wire shapes, as far as this adapter reads them.
 *
 * Only the fields the adapter consumes are declared. The Matrix spec is large,
 * versioned, and extended by MSC proposals every month; transcribing it would be
 * a second copy of the spec that rots. A field is here because something reads
 * it.
 *
 * @module @super110/adaptor-matrix/wire
 */

/**
 * One piece of "where does this message point" metadata.
 *
 * Matrix replies are relations, not embedded copies: `m.in_reply_to` carries
 * only the event id of the quoted message. Reading the quoted words is a second
 * request — `/rooms/{roomId}/event/{eventId}` — which is why {@link Source.message}
 * exists at all.
 */
export interface MatrixRelatesTo {
  /** `m.replace` marks an edit; an edited message is the same words said again. */
  readonly rel_type?: string
  /** The quoted event, on a plain reply. */
  readonly 'm.in_reply_to'?: { readonly event_id?: string }
}

/** Mentions metadata (stable as of Client-Server API v1.7, MSC3952). */
export interface MatrixMentions {
  readonly user_ids?: readonly string[]
  /** `@room`: aimed at the whole room, which is not the same as calling the bot. */
  readonly room?: boolean
}

/** What an `m.room.message` carries. */
export interface MatrixMessageContent {
  /** `m.text`, `m.notice`, `m.image`, `m.file`, `m.audio`, `m.video`, `m.emote` … */
  readonly msgtype?: string
  /** The human-readable body. For media types this is a filename or a caption. */
  readonly body?: string
  /** `mxc://server/id` of uploaded media. */
  readonly url?: string
  readonly filename?: string
  readonly info?: {
    readonly mimetype?: string
    readonly size?: number
    readonly w?: number
    readonly h?: number
  }
  readonly 'm.mentions'?: MatrixMentions
  readonly 'm.relates_to'?: MatrixRelatesTo
}

/**
 * One event.
 *
 * `event_id` is assigned by the homeserver and is stable forever, including
 * across a reconnect that replays the same timeline window — which is exactly
 * the property the core needs for idempotency.
 */
export interface MatrixEvent {
  readonly type?: string
  readonly event_id?: string
  readonly sender?: string
  /** Epoch milliseconds, as the homeserver saw it. */
  readonly origin_server_ts?: number
  readonly room_id?: string
  readonly state_key?: string
  readonly content?: Record<string, unknown>
  readonly unsigned?: { readonly age?: number }
}

/** What one joined room carries in a `/sync` answer. */
export interface MatrixJoinedRoom {
  readonly timeline?: { readonly events?: readonly MatrixEvent[]; readonly limited?: boolean }
  /** Room state that changed during this sync — names, memberships, topics. */
  readonly state?: { readonly events?: readonly MatrixEvent[] }
  readonly summary?: {
    /** Members to name the room by when it has no `m.room.name`. */
    readonly 'm.heroes'?: readonly string[]
    readonly 'm.joined_member_count'?: number
  }
  readonly unread_notifications?: { readonly notification_count?: number }
}

/** The `/sync` answer. */
export interface MatrixSyncResponse {
  /** Stream position; the next request must carry it back as `since`. */
  readonly next_batch?: string
  readonly rooms?: { readonly join?: Readonly<Record<string, MatrixJoinedRoom>> }
  /** Account-scoped data such as `m.direct`, which is how a DM room is named. */
  readonly account_data?: { readonly events?: readonly MatrixEvent[] }
}

/** One page of `/rooms/{roomId}/messages`. */
export interface MatrixMessagesResponse {
  readonly chunk?: readonly MatrixEvent[]
  readonly start?: string
  readonly end?: string
}

/** What `/account/whoami` answers. */
export interface MatrixWhoami {
  readonly user_id?: string
  readonly device_id?: string
}

/** What a password login answers. */
export interface MatrixLoginResponse {
  readonly user_id?: string
  readonly access_token?: string
  readonly device_id?: string
}

/** What a media upload answers. */
export interface MatrixMediaUpload {
  readonly content_uri?: string
}

/** A profile answer: the display name and avatar a person is currently using. */
export interface MatrixProfile {
  readonly displayname?: string
  readonly avatar_url?: string
}

/**
 * `m.direct` account data: which human owns which direct room.
 *
 * The shape is a map from user id to room ids, and it is the only place Matrix
 * records "this room is a two-person chat" — the room itself looks like any
 * other room with two members.
 */
export type MatrixDirectMap = Readonly<Record<string, readonly string[]>>

/** Matrix's error body, on any non-2xx answer. */
export interface MatrixErrorBody {
  readonly errcode?: string
  readonly error?: string
  /** How long the homeserver wants to be left alone, on `M_LIMIT_EXCEEDED`. */
  readonly retry_after_ms?: number
}
