/**
 * WeCom smart-bot wire shapes, as far as this adapter reads them.
 *
 * The long connection is plain JSON in both directions, so there is no
 * generated protocol file to keep in step. Only the fields something here
 * consumes are declared: the platform sends more, and every extra field is one
 * more thing to keep true.
 *
 * Two asymmetries are the platform's, not this file's, and both are easy to
 * get wrong by assuming symmetry:
 *
 * - an inbound callback says `chattype` (a string, "single" | "group"), while
 *   an outbound `aibot_send_msg` says `chat_type` (an integer, 1 | 2);
 * - `aibot_send_msg` accepts only `markdown` and `template_card`, never
 *   `text`, even though `aibot_respond_msg` does accept text.
 *
 * Documented at https://developer.work.weixin.qq.com/document/path/101463.
 *
 * @module @super110/adaptor-wecom/wire
 */

/** One frame's envelope. Every frame up and down is this shape. */
export interface WecomFrame {
  /**
   * Which business frame this is.
   *
   * A frame the client sends always names one. A frame the server sends as an
   * *answer* omits it and carries `errcode` / `errmsg` instead, which is why
   * pairing an answer with its request goes through `headers.req_id`.
   */
  readonly cmd?: string
  readonly headers?: WecomFrameHeaders
  /** Left raw: its shape follows `cmd`, and the two are read together. */
  readonly body?: unknown
  /** Only on the server's answer to a client frame; 0 means it accepted it. */
  readonly errcode?: number
  readonly errmsg?: string
}

export interface WecomFrameHeaders {
  /** Correlation id, echoed back in the answer to this exact frame. */
  readonly req_id?: string
}

/** The body of an `aibot_subscribe` frame. The credentials live here and nowhere else. */
export interface WecomSubscribeBody {
  readonly bot_id: string
  readonly secret: string
}

/**
 * Where one attachment's bytes are, and what key they are under.
 *
 * The url is a pre-signed object-storage address, so it expires; the key is
 * minted per url rather than configured. Both are useless without the other,
 * and neither is a value any consumer of this adapter could act on — which is
 * why normalization drops them instead of putting the url on an attachment.
 */
export interface WecomMediaBody {
  readonly url?: string
  /** Base64 AES-256 key; its first 16 bytes double as the CBC IV. */
  readonly aeskey?: string
}

/** One run of a 图文混排 message, in the order the sender composed it. */
export interface WecomMixedItem {
  /** `text` | `voice` | `image` | `file` | `video`. */
  readonly msgtype?: string
  readonly text?: { readonly content?: string }
  /** A transcript, not audio. See {@link WecomMsgCallbackBody.voice}. */
  readonly voice?: { readonly content?: string }
  readonly image?: WecomMediaBody
  readonly file?: WecomMediaBody
  readonly video?: WecomMediaBody
}

/** The body of an `aibot_msg_callback` frame: one message a person sent. */
export interface WecomMsgCallbackBody {
  /** Platform message id. The idempotency key this adapter reports. */
  readonly msgid?: string
  /** The bot's own id, as the platform names it on the wire. */
  readonly aibotid?: string
  /** The conversation. Present for a group, and for a direct chat too. */
  readonly chatid?: string
  /** `single` or `group`. A string here, an integer on the way out. */
  readonly chattype?: string
  readonly from?: { readonly userid?: string }
  /** `text` | `voice` | `image` | `file` | `video` | `mixed`. */
  readonly msgtype?: string
  readonly text?: { readonly content?: string }
  /**
   * A transcription, not audio.
   *
   * WeCom runs speech recognition on its side and delivers only the words, so a
   * voice note costs no download, no media key and no storage — it is a
   * sentence that happened to be spoken.
   */
  readonly voice?: { readonly content?: string }
  readonly image?: WecomMediaBody
  readonly file?: WecomMediaBody
  readonly video?: WecomMediaBody
  readonly mixed?: { readonly msg_item?: readonly WecomMixedItem[] }
  /** Unix seconds. */
  readonly create_time?: number
}

/** The body of an `aibot_event_callback` frame. Only the type is read. */
export interface WecomEventCallbackBody {
  readonly event?: { readonly eventtype?: string }
}

/** What `aibot_send_msg` accepts. Spelled out because `text` is refused. */
export const SEND_MSGTYPE_MARKDOWN = 'markdown'

/** The receiver kind an `aibot_send_msg` body declares. Integers, not strings. */
export const CHAT_TYPE_SINGLE = 1
export const CHAT_TYPE_GROUP = 2

/** The body of an `aibot_send_msg` frame. */
export interface WecomSendBody {
  readonly chatid: string
  /** 1 for a direct chat, 2 for a group. */
  readonly chat_type: number
  readonly msgtype: typeof SEND_MSGTYPE_MARKDOWN
  readonly markdown: { readonly content: string }
}

/**
 * Event types the platform pushes that this adapter has to notice.
 *
 * `disconnected_event` is the important one: WeCom allows one live connection
 * per bot, so a second subscriber gets the first one kicked with this event
 * rather than with a socket error. Reconnecting immediately is what the event
 * asks for; treating it as a normal drop would work by accident.
 */
export const EVENT_DISCONNECTED = 'disconnected_event'
