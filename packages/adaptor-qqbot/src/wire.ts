/**
 * QQ open-platform wire shapes, declared only as far as this adapter reads them.
 *
 * This is the *official* QQ bot API (q.qq.com), not OneBot. The two are different
 * products with different ids — this one addresses people by OpenID, an opaque
 * per-bot identifier, while OneBot addresses them by QQ number — which is why the
 * two adapters register different source kinds and never share a thread.
 *
 * A field gets a line here once a line of code reads it. The platform's payloads
 * grow, and a transcription of the whole documentation would rot on the same
 * schedule as the documentation.
 *
 * @module @super110/adaptor-qqbot/wire
 */

/** Gateway opcodes. Only the ones this adapter sends or understands. */
export const GatewayOp = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RESUME: 6,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const

/** Intents this adapter can ask for, as the platform's bit positions. */
export const Intent = {
  /** C2C_MESSAGE_CREATE and GROUP_AT_MESSAGE_CREATE: the one a QQ bot needs. */
  GROUP_AND_C2C_EVENT: 1 << 25,
  /** AT_MESSAGE_CREATE in a guild channel. A base permission, so it is free. */
  PUBLIC_GUILD_MESSAGES: 1 << 30,
} as const

/**
 * One gateway frame.
 *
 * `s` is the sequence number of the stream position, and a heartbeat carries the
 * latest one back so the platform can tell which stretch of the stream the client
 * has actually seen. `t`/d only mean anything on a DISPATCH.
 */
export interface GatewayPayload {
  /** Event id on a DISPATCH frame; the same id a passive reply is sent against. */
  readonly id?: string
  readonly op: number
  readonly d?: unknown
  readonly s?: number | null
  readonly t?: string | null
}

/** The op 10 HELLO payload: how often to heartbeat, in milliseconds. */
export interface GatewayHello {
  readonly heartbeat_interval?: number
}

/** The op 2 IDENTIFY payload. */
export interface GatewayIdentify {
  /** `QQBot <access_token>`. The only place the token travels on this link. */
  readonly token: string
  readonly intents: number
  /** `[shardIndex, shardCount]`; a bot that does not shard sends `[0, 1]`. */
  readonly shard: readonly [number, number]
  readonly properties: {
    readonly $os: string
    readonly $browser: string
    readonly $device: string
  }
}

/** The op 6 RESUME payload: which session, and after which sequence number. */
export interface GatewayResume {
  readonly token: string
  readonly session_id: string
  readonly seq: number | null
}

/**
 * A person, a bot, or the account this connection is signed in as.
 *
 * Which OpenID field is filled depends on the scene, and the platform fills more
 * than one: `member_openid` in a group, `user_openid` in a single chat, and `id`
 * in both. They are the same person only insofar as the platform says so, and none
 * of them is a QQ number.
 */
export interface QqbotUser {
  readonly id?: string
  readonly username?: string
  /** True for bot accounts, including this one. */
  readonly bot?: boolean
  readonly member_openid?: string
  readonly user_openid?: string
  readonly union_openid?: string
  /** `member` | `admin` | `owner` in a group. */
  readonly member_role?: string
}

/** One attachment. `content_type` is what says whether it is a picture. */
export interface QqbotAttachment {
  /** Signed CDN address; it expires, so it is not kept as an address of record. */
  readonly url?: string
  readonly filename?: string
  /** `image/png`, `video/mp4`, `voice`, `file` … */
  readonly content_type?: string
  readonly size?: number
  readonly width?: number
  readonly height?: number
  /** Speech-to-text the platform already ran on a voice message. */
  readonly asr_refer_text?: string
}

/** Where a message was sent from: the quoting context lives in `ext`. */
export interface QqbotMessageScene {
  readonly source?: string
  /** `key=value` strings; `ref_msg_idx` names the quoted message by index, not by id. */
  readonly ext?: readonly string[]
}

/**
 * The `d` of one message event.
 *
 * Group and channel events carry an OpenID of the conversation; a channel
 * message carries the channel's own id instead, which is a different id space.
 */
export interface QqbotMessage {
  /** Message id. Unique per conversation and stable across a redelivery. */
  readonly id?: string
  /** Already stripped of the @-mention prefix by the platform. */
  readonly content?: string
  /** RFC 3339, not epoch milliseconds. */
  readonly timestamp?: string
  readonly group_openid?: string
  readonly channel_id?: string
  readonly guild_id?: string
  readonly author?: QqbotUser
  readonly attachments?: readonly QqbotAttachment[]
  readonly mentions?: readonly QqbotUser[]
  readonly message_scene?: QqbotMessageScene
  /** `0` for text; other values describe a richer body this adapter flattens. */
  readonly message_type?: number
}

/** The `d` of a READY frame: who this connection is signed in as. */
export interface GatewayReady {
  readonly session_id?: string
  readonly user?: QqbotUser
  readonly shard?: readonly number[]
}

/** An access token and how long it lasts. `expires_in` arrives as a string in practice. */
export interface AccessTokenGrant {
  readonly access_token?: string
  readonly expires_in?: number | string
  /** Present instead of a token when the credentials were refused. */
  readonly code?: number
  readonly message?: string
}

/** What the media upload answers: one opaque `file_info` to send back verbatim. */
export interface FileUploadResult {
  readonly file_info?: string
  readonly file_uuid?: string
  /** Seconds the `file_info` stays usable; 0 means it does not expire. */
  readonly ttl?: number
}

/** The platform's error body, on any non-2xx answer. */
export interface ApiErrorBody {
  /** QQ's numeric error code. */
  readonly code?: unknown
  readonly message?: unknown
  readonly err_code?: unknown
  readonly trace_id?: unknown
}
