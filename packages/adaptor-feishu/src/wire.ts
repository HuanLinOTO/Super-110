/**
 * Feishu / Lark open-platform wire shapes, as far as this adapter reads them.
 *
 * Only the fields something here consumes are declared. The platform's payloads
 * are large and grow; transcribing all of them would be a second copy of the
 * documentation, rotting quietly. A field is here because a line reads it.
 *
 * Two message shapes, deliberately kept apart: an event push and a read-back
 * answer carry the same facts in different envelopes. Merging them into one
 * interface would compile, then hand a sender id in the wrong field to whoever
 * trusted it — the push nests ids under `sender.sender_id`, the read API puts a
 * single string on `sender.id`.
 *
 * @module @super110/adaptor-feishu/wire
 */

/**
 * The envelope every open-platform REST call answers with.
 *
 * `code` is the platform's own verdict and 0 means success — an HTTP 200 with
 * `code: 99991663` is a rejected call, which is why nothing here trusts the
 * status line alone.
 */
export interface FeishuEnvelope {
  readonly code: number
  readonly msg: string
}

/**
 * The tenant token answer.
 *
 * The token sits at the top level next to `code`, not inside `data`, which is
 * the platform's one inconsistency in this family.
 */
export interface FeishuTokenEnvelope extends FeishuEnvelope {
  readonly tenant_access_token?: string
  /** Lifetime in seconds. */
  readonly expire?: number
}

/** Three ids for the same person; `open_id` is the one an app is given. */
export interface FeishuOpenId {
  readonly open_id?: string
  readonly union_id?: string
  readonly user_id?: string
}

/** One at-mention. `key` is the placeholder that stands in the message text. */
export interface FeishuMention {
  /** e.g. `@_user_1` — the substring the platform left where the name was. */
  readonly key: string
  readonly id?: FeishuOpenId
  readonly name?: string
  readonly tenant_key?: string
}

/** Who sent a pushed message. */
export interface FeishuEventSender {
  readonly sender_id?: FeishuOpenId
  /** `user` for a person, `app` for a bot or another app. */
  readonly sender_type?: string
  readonly tenant_key?: string
}

/**
 * One message as an event push reports it.
 *
 * `content` is a JSON string, not an object: the platform quotes it as a string
 * and its shape depends on `message_type`. Unpacking it is the normalizer's job.
 */
export interface FeishuEventMessage {
  readonly message_id: string
  /** The message this one replies to, when it replies to a specific one. */
  readonly parent_id?: string
  /** The first message of the thread. */
  readonly root_id?: string
  readonly thread_id?: string
  /** Epoch milliseconds, quoted as a string. */
  readonly create_time: string
  readonly chat_id: string
  /** `p2p` for a direct chat, `group` for a group, `topic` for a topic group. */
  readonly chat_type: string
  /** `text`, `image`, `file`, `audio`, `media`, `post`, `merge_forward`, ... */
  readonly message_type: string
  /** JSON text; its shape depends on `message_type`. */
  readonly content: string
  readonly mentions?: readonly FeishuMention[]
}

/** The body of `im.message.receive_v1`. */
export interface FeishuMessageEvent {
  readonly sender?: FeishuEventSender
  readonly message?: FeishuEventMessage
}

/** The v2 event header: which event this is and who it belongs to. */
export interface FeishuEventHeader {
  readonly event_id?: string
  readonly event_type?: string
  readonly create_time?: string
  /** Verification token, when the console's security settings put one here. */
  readonly token?: string
  readonly app_id?: string
  readonly tenant_key?: string
}

/** One v2 event push. */
export interface FeishuEventPayload {
  readonly schema?: string
  readonly header?: FeishuEventHeader
  readonly event?: FeishuMessageEvent
}

/** The console's address check: answer with the same challenge, nothing else. */
export interface FeishuUrlVerification {
  readonly type: 'url_verification'
  readonly challenge: string
  readonly token?: string
}

/** An encrypted push: everything else is inside `encrypt`. */
export interface FeishuEncryptedPayload {
  readonly encrypt: string
}

/** Anything the callback endpoint can be handed. */
export type FeishuCallbackPayload = FeishuUrlVerification | FeishuEventPayload | FeishuEncryptedPayload

/**
 * One message as the read API reports it.
 *
 * Different from {@link FeishuEventMessage} on purpose: the sender is flattened
 * to one id string, `body.content` wraps the same JSON text, and `deleted`
 * shows up so a recalled message can be told apart from a missing one.
 */
export interface FeishuApiMessage {
  readonly message_id: string
  readonly root_id?: string
  readonly parent_id?: string
  readonly thread_id?: string
  readonly chat_id: string
  readonly msg_type?: string
  /** Epoch milliseconds, as a string. */
  readonly create_time?: string
  readonly update_time?: string
  readonly deleted?: boolean
  readonly sender?: {
    readonly id?: string
    readonly id_type?: string
    /** `user`, `app`, or `anonymous`. */
    readonly sender_type?: string
  }
  readonly body?: { readonly content?: string }
  readonly mentions?: readonly FeishuMention[]
}

/** `GET /open-apis/im/v1/messages` and `.../messages/:id`. */
export interface FeishuMessageListData {
  readonly items?: readonly FeishuApiMessage[]
  readonly has_more?: boolean
  readonly page_token?: string
}

/** `POST /open-apis/im/v1/messages` — what the platform accepted. */
export interface FeishuSendData {
  readonly message_id?: string
  readonly chat_id?: string
  readonly create_time?: string
}

/** `POST /open-apis/im/v1/images`. */
export interface FeishuImageData {
  readonly image_key?: string
}

/** `POST /open-apis/im/v1/files`. */
export interface FeishuFileData {
  readonly file_key?: string
}

/** `GET /open-apis/bot/v3/info` — who this app's bot is. */
export interface FeishuBotInfoData {
  readonly bot?: {
    readonly open_id?: string
    readonly app_name?: string
    readonly avatar_url?: string
    readonly activate_status?: number
  }
}

/** The JSON text `message_type: text` carries. */
export interface FeishuTextContent {
  readonly text?: string
}

/** One inline element of a rich-text (`post`) paragraph. */
export interface FeishuPostElement {
  readonly tag?: string
  readonly text?: string
  readonly image_key?: string
  readonly user_id?: string
  readonly user_name?: string
  readonly href?: string
  readonly file_key?: string
  readonly file_name?: string
  readonly duration?: number
}

/** The JSON text `message_type: post` carries. */
export interface FeishuPostContent {
  readonly title?: string
  /** Paragraphs, each a list of inline elements. */
  readonly content?: readonly (readonly FeishuPostElement[])[]
}

/** The JSON text `message_type: image`. */
export interface FeishuImageContent {
  readonly image_key?: string
}

/** The JSON text `message_type: file` / `audio` / `media`. */
export interface FeishuFileContent {
  readonly file_key?: string
  readonly file_name?: string
  readonly duration?: number
}
