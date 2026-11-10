/**
 * DingTalk wire shapes, as far as this adapter reads them.
 *
 * Only the fields the adapter consumes are declared. DingTalk sends a great deal
 * more, and every one of those fields is one more thing to keep true as the
 * platform adds more; a field is here because something reads it.
 *
 * The callback body is the awkward one: the Stream frame carries it as a JSON
 * *string* inside a JSON document, so it has to be declared once as the envelope
 * and once as the body inside it.
 *
 * @module @super110/adaptor-dingtalk/wire
 */

/** One person the message @-mentioned. */
export interface DingtalkAtUser {
  /** Encrypted platform id. */
  readonly dingtalkId?: string
  /** The userId inside the organisation; empty for someone outside it. */
  readonly staffId?: string
  readonly unionId?: string
}

/** One piece of a rich-text message: either words or a picture. */
export interface DingtalkRichTextItem {
  readonly text?: string
  /** Present on a picture inside rich text; a handle, not a URL. */
  readonly downloadCode?: string
  readonly type?: string
}

/** Where a picture or file's bytes can be fetched from, once exchanged for a URL. */
export interface DingtalkMediaContent {
  /** Handle the download API trades for a short-lived URL. */
  readonly downloadCode?: string
  readonly duration?: number
  readonly fileName?: string
  readonly richText?: readonly DingtalkRichTextItem[]
}

/**
 * One robot callback body — what a person said, as DingTalk reports it.
 *
 * Everything identifying is encrypted by the platform (`senderId`,
 * `conversationId`, `msgId`): they are still stable strings, they are simply not
 * the human-readable ids a person sees in the client. Nothing here treats them
 * as anything but opaque.
 */
export interface DingtalkBotMessage {
  /** `1` is a one-to-one chat, `2` is a group. Declared wide because it arrives as a string. */
  readonly conversationType?: string
  /** Group id, or the one-to-one conversation id. The sending API's `openConversationId`. */
  readonly conversationId?: string
  /** Group title. Absent in a one-to-one chat. */
  readonly conversationTitle?: string
  /** Encrypted message id; unique per conversation, stable across a replay. */
  readonly msgId?: string
  /** `text` | `richText` | `picture` | `audio` | `video` | `file`. */
  readonly msgtype?: string
  /** Milliseconds, and the platform is not consistent about sending it as a number or a string. */
  readonly createAt?: string | number
  readonly senderNick?: string
  /** The sender's organisation userId. Empty when they are not in the robot's organisation. */
  readonly senderStaffId?: string
  readonly senderUnionId?: string
  /** Encrypted sender id. Always present, which is why it is the identity of last resort. */
  readonly senderId?: string
  /** Encrypted id of the robot itself, as the platform sees it. */
  readonly chatbotUserId?: string
  /** Whether the robot was @-mentioned in this message. */
  readonly isInAtList?: boolean
  readonly atUsers?: readonly DingtalkAtUser[]
  /** Who the robot is, encoded; also present on the sending API's configuration. */
  readonly robotCode?: string
  readonly text?: { readonly content?: string }
  /** Present on every kind except text; its shape follows `msgtype`. */
  readonly content?: DingtalkMediaContent
  /**
   * A URL that answers in this conversation for a short while.
   *
   * Unused: it expires, and a queued reply may well outlive it. The robot send
   * APIs take the conversation id instead, which does not rot while a ticket
   * waits for a worker.
   */
  readonly sessionWebhook?: string
  readonly sessionWebhookExpiredTime?: number
  readonly isAdmin?: boolean
}

/** The headers of one Stream frame. */
export interface DingtalkFrameHeaders {
  /** Business topic, e.g. `/v1.0/im/bot/messages/get` or `ping`. */
  readonly topic?: string
  /** Echoed back in the ack; that is what the platform counts as delivered. */
  readonly messageId?: string
  readonly contentType?: string
  readonly time?: string
  readonly [extra: string]: unknown
}

/**
 * One frame pushed down the Stream socket.
 *
 * `SYSTEM` carries ping and disconnect, `CALLBACK` carries the robot messages
 * this adapter is here for, `EVENT` carries organisation events it ignores.
 */
export interface DingtalkFrame {
  readonly specVersion?: string
  readonly type?: string
  readonly headers?: DingtalkFrameHeaders
  /** A JSON document, not an object. */
  readonly data?: string
}

/** What the platform accepts as an answer to one frame. */
export interface DingtalkAck {
  readonly code: number
  readonly message: string
  readonly headers: { readonly messageId: string; readonly contentType: string }
  readonly data: string
}

/** What registering a Stream connection returns. */
export interface DingtalkGatewayCredentials {
  /** Host and path of the socket, e.g. `wss://wss-open-connection.dingtalk.com:443/connect`. */
  readonly endpoint: string
  /** Valid for 90 seconds and for exactly one connection. Never stored, never reused. */
  readonly ticket: string
}

/** One access token, as the token endpoint reports it. */
export interface DingtalkAccessToken {
  readonly accessToken: string
  /** Seconds. 7200 in practice; read rather than assumed. */
  readonly expireIn: number
}

/**
 * What the robot send APIs answer with.
 *
 * Only `processQueryKey` is declared, and only for diagnostics: whether a send
 * worked is decided by the HTTP status, so a body shape change cannot turn a
 * delivered message into a failed one here.
 */
export interface DingtalkSendResult {
  readonly processQueryKey?: string
  /** One-to-one sends report recipients the platform refused. */
  readonly invalidStaffIdList?: readonly string[]
  readonly flowControlledStaffIdList?: readonly string[]
}
