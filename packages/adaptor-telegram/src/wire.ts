/**
 * Telegram Bot API wire shapes, as far as this adapter reads them.
 *
 * Only the fields the adapter consumes are declared. The API sends a great deal
 * more and adds more every year; transcribing all of it would be a second copy
 * of the documentation that rots. A field is here because something reads it.
 *
 * @module @super110/adaptor-telegram/wire
 */

/** One person or bot. */
export interface TelegramUser {
  readonly id: number
  readonly is_bot: boolean
  readonly first_name: string
  readonly last_name?: string
  /** Without the leading `@`. Bots almost always have one; people may not. */
  readonly username?: string
}

/**
 * A conversation.
 *
 * `type` is the whole reason a Telegram thread needs a channel kind: private
 * chats, groups, supergroups and channels all arrive through this one object,
 * and only this field says which is which. Group ids are negative, which is also
 * what keeps them from colliding with a user id.
 */
export interface TelegramChat {
  readonly id: number
  readonly type: string
  readonly title?: string
  readonly username?: string
  readonly first_name?: string
  readonly last_name?: string
}

/**
 * One piece of formatting the API splits out of a message.
 *
 * `offset` and `length` count UTF-16 code units, the same unit `String.slice`
 * counts, so an entity can be cut out of the text without decoding anything.
 */
export interface TelegramEntity {
  readonly type: string
  readonly offset: number
  readonly length: number
  /** Present on `text_mention`: how the API names a user who has no username. */
  readonly user?: TelegramUser
}

/** One size of a picture the API has already stored. */
export interface TelegramPhotoSize {
  readonly file_id: string
  readonly file_size?: number
  readonly width: number
  readonly height: number
}

/** Any attachment the API reports as an id plus some metadata. */
export interface TelegramFilePayload {
  readonly file_id: string
  readonly file_name?: string
  readonly mime_type?: string
  readonly file_size?: number
}

/** One message, as the API reports it. */
export interface TelegramMessage {
  readonly message_id: number
  /** Absent on channel posts, which is why those are not admitted. */
  readonly from?: TelegramUser
  readonly chat: TelegramChat
  /** Unix seconds. */
  readonly date: number
  readonly text?: string
  readonly caption?: string
  readonly entities?: readonly TelegramEntity[]
  readonly caption_entities?: readonly TelegramEntity[]
  readonly reply_to_message?: TelegramMessage
  readonly photo?: readonly TelegramPhotoSize[]
  readonly document?: TelegramFilePayload
  readonly animation?: TelegramFilePayload
  readonly audio?: TelegramFilePayload
  readonly voice?: TelegramFilePayload
  readonly video?: TelegramFilePayload
  readonly sticker?: TelegramFilePayload
}

/** One entry of a `getUpdates` answer. */
export interface TelegramUpdate {
  readonly update_id: number
  readonly message?: TelegramMessage
  readonly edited_message?: TelegramMessage
  readonly channel_post?: TelegramMessage
  readonly edited_channel_post?: TelegramMessage
}

/** Telegram's answer envelope, on success and on failure alike. */
export interface TelegramEnvelope<T> {
  readonly ok: boolean
  readonly result?: T
  readonly error_code?: number
  readonly description?: string
  /** Only on a 429: how long the platform wants to be left alone. */
  readonly parameters?: { readonly retry_after?: number }
}
