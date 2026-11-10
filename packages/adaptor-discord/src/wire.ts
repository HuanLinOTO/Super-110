/**
 * Discord's wire shapes, declared only as far as this adapter reads them.
 *
 * Discord's payloads grow every year: one MESSAGE_CREATE carries more than a
 * hundred fields and this bot will never look at most of them. Transcribing all of
 * it would be a second copy of the official documentation, and it would rot on the
 * same schedule. So there is one rule: a field gets a line here once a line of code
 * reads it.
 *
 * @module @super110/adaptor-discord/wire
 */

/** One person or bot. */
export interface DiscordUser {
  readonly id: string
  readonly username: string
  /** The current display name. Discord is turning username into an immutable handle, so show this. */
  readonly global_name?: string | null
  /** True for bot accounts. Messages from people never carry the field. */
  readonly bot?: boolean
}

/** One guild. A channel name means nothing on its own, which is why the guild's is kept. */
export interface DiscordGuild {
  readonly id: string
  readonly name?: string
  /** Only on GUILD_CREATE: every channel in this guild, handed over at once at startup. */
  readonly channels?: readonly DiscordChannel[]
}

/**
 * One conversation.
 *
 * type is the only field that matters here: channels, DMs, group DMs, voice rooms,
 * categories and forums all arrive through this single object, and only this number
 * says which is which. A number rather than guessing from which fields are present,
 * because has-recipients-means-a-DM gets group DMs wrong.
 */
export interface DiscordChannel {
  readonly id: string
  readonly type: number
  /** Channel name (guild channels have one, DMs do not). */
  readonly name?: string | null
  readonly guild_id?: string
}

/** One attachment's metadata. url is a signed CDN address and carries no bot token. */
export interface DiscordAttachment {
  readonly id: string
  readonly filename: string
  readonly content_type?: string
  readonly size: number
  readonly url: string
  readonly proxy_url?: string
  readonly width?: number | null
  readonly height?: number | null
}

/** One sticker. Discord hands out a name and a format; the picture itself lives on the CDN. */
export interface DiscordSticker {
  readonly id: string
  readonly name: string
  readonly format_type?: number
}

/** One embed card. Bots love them; people rarely use them. */
export interface DiscordEmbed {
  readonly type?: string
  readonly title?: string
  readonly description?: string
  readonly url?: string
}

/** A pointer to the quoted message. Once the target is deleted Discord keeps the pointer and drops the body. */
export interface DiscordMessageReference {
  readonly message_id?: string
  readonly channel_id?: string
  readonly guild_id?: string
}

/** One message, in the shape MESSAGE_CREATE carries it. */
export interface DiscordMessage {
  readonly id: string
  readonly channel_id: string
  readonly guild_id?: string
  readonly author: DiscordUser
  /** ISO-8601 with an offset, not seconds. */
  readonly timestamp: string
  readonly content: string
  /** 0 is an ordinary message, 19 is a reply, everything else is a system message (joins, pins). */
  readonly type: number
  readonly mentions?: readonly DiscordUser[]
  readonly message_reference?: DiscordMessageReference
  /** The quoted message in full. Discord stops attaching it once the target is deleted. */
  readonly referenced_message?: DiscordMessage | null
  readonly attachments?: readonly DiscordAttachment[]
  readonly sticker_items?: readonly DiscordSticker[]
  readonly embeds?: readonly DiscordEmbed[]
  /** Messages posted through a webhook carry this, while author.bot is not necessarily true. */
  readonly webhook_id?: string
  /** Attached to a message only when channel information is missing elsewhere; ordinary gateway events omit it. */
  readonly channel?: DiscordChannel
  readonly guild?: DiscordGuild
}

/** Gateway opcodes. Only the ones this adapter sends or understands. */
export const GatewayOp = {
  DISPATCH: 0,
  HEARTBEAT: 1,
  IDENTIFY: 2,
  RECONNECT: 7,
  INVALID_SESSION: 9,
  HELLO: 10,
  HEARTBEAT_ACK: 11,
} as const

/**
 * One gateway frame.
 *
 * s (the sequence number) exists only on DISPATCH, and a heartbeat carries it back
 * verbatim so the server can tell which stretch of the stream that heartbeat belongs
 * to. t is the event name, also DISPATCH-only.
 */
export interface GatewayFrame {
  readonly op: number
  readonly d?: unknown
  /** The DISPATCH sequence number. */
  readonly s?: number | null
  /** The DISPATCH event name, e.g. MESSAGE_CREATE. */
  readonly t?: string | null
}

/** The op 10 HELLO payload: how often to heartbeat. */
export interface GatewayHello {
  readonly heartbeat_interval: number
}

/** The op 2 IDENTIFY payload. */
export interface GatewayIdentify {
  readonly token: string
  readonly intents: number
  readonly properties: {
    readonly os: string
    readonly browser: string
    readonly device: string
  }
}

/** The part of the READY event this adapter needs: who we are. */
export interface GatewayReady {
  readonly user: DiscordUser
  readonly session_id?: string
  readonly guilds?: readonly { readonly id: string }[]
}

/** The REST error envelope. On a 429, retry_after is in seconds (possibly fractional). */
export interface DiscordApiError {
  readonly code?: number
  readonly message?: string
  readonly retry_after?: number
  /** On a 429 this can also be a global rate limit. */
  readonly global?: boolean
}
