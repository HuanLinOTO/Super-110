/**
 * The card `super110_reply` draws instead of a raw tool row.
 *
 * A reply is the one thing this bot exists to do, and the generic tool row shows
 * it as a name, a JSON argument blob and a token count. What a person wants to
 * check is exactly what that row hides: which conversation this went to, what it
 * said, and whether it left.
 *
 * The shell dispatches this seat by wire name, so nothing here guesses: if this
 * card is on screen, the call was `super110_reply`.
 *
 * @module @super110/panel/client/ReplyCard
 */

import { useState } from 'react'
import type { ReactElement } from 'react'
import { clockOf, ContentDialog, Fact, worthOpening, type Opened } from './card-parts.tsx'
import { CARD_STYLES } from './styles.ts'

/** What the tool was asked to do. */
interface ReplyArgs {
  readonly text?: string
  readonly kind?: string
  readonly attachments?: readonly string[]
  readonly to?: string
}

/** What the tool answered. */
interface ReplyResult {
  readonly ok?: boolean
  readonly reason?: string
  readonly message?: string
  readonly receipt?: {
    readonly messageId?: string
    readonly thread?: {
      readonly source?: string
      readonly instance?: string
      readonly channel?: string
      readonly channelId?: string
      readonly channelName?: string
    }
  }
}

/** One tool call as the shell hands it to its keyed seat. */
interface ToolCall {
  readonly phase?: string
  readonly argsRaw?: string
  readonly args?: unknown
  readonly time?: number
  readonly content?: readonly { readonly type?: string; readonly text?: string }[]
  readonly isError?: boolean
}

/** What a source's channel is called in a sentence. */
const CHANNEL: Readonly<Record<string, string>> = {
  group: '群',
  private: '私聊',
  issue: '议题',
  chat: '会话',
}

/** The arguments, from whichever stage has them. */
function argsOf(block: ToolCall): ReplyArgs {
  if (typeof block.argsRaw === 'string' && block.argsRaw !== '') {
    try {
      return JSON.parse(block.argsRaw) as ReplyArgs
    } catch {
      // A call whose arguments are still streaming parses as nothing; the card
      // then says so rather than showing half a JSON blob.
    }
  }
  if (typeof block.args === 'object' && block.args !== null) return block.args as ReplyArgs
  return {}
}

/** The tool's answer, flattened out of its single text block. */
function resultOf(block: ToolCall): ReplyResult {
  const text = (block.content ?? [])
    .filter((entry) => entry.type === 'text' && typeof entry.text === 'string')
    .map((entry) => entry.text ?? '')
    .join('')
  if (text === '') return {}
  try {
    return JSON.parse(text) as ReplyResult
  } catch {
    return { message: text }
  }
}

/** Where a receipt says the message actually landed. */
function receiptPlace(result: ReplyResult): string {
  const thread = result.receipt?.thread
  if (thread === undefined) return ''
  const named = thread.channelName === undefined || thread.channelName === ''
    ? (CHANNEL[thread.channel ?? ''] ?? thread.channel ?? '') + ' ' + (thread.channelId ?? '')
    : thread.channelName
  return (thread.source ?? '') + ' · ' + named
}

/**
 * One reply.
 *
 * @param props - the call the shell hands its `tool.call.toolview` occupant.
 * @returns the card.
 */
export function ReplyCard(props: ToolCall & { readonly block?: ToolCall }): ReactElement {
  const [opened, setOpened] = useState<Opened | null>(null)
  // The seat hands the call data either flat or under `block`, depending on how
  // the slot composes its owner; reading both costs one line and makes the card
  // indifferent to that.
  const block: ToolCall = props.block ?? props
  const args = argsOf(block)
  const result = (props.phase ?? block.phase) === 'result' ? resultOf(block) : undefined
  const at = typeof block.time === 'number' ? block.time : Date.now()
  const text = args.text ?? ''
  const sent = result?.ok === true
  const failed = result !== undefined && result.ok !== true

  // The receipt is the truth about where a message went; the argument is only
  // where it was asked to go, and the tool may have resolved it itself.
  const where = receiptPlace(result ?? {}) !== ''
    ? receiptPlace(result ?? {})
    : args.to !== undefined && args.to !== ''
      ? args.to
      : '刚说话的会话'

  const title = args.kind === 'progress' ? '发送 · 跟进' : '发送'

  return (
    <article className="s110-card" data-kind="reply">
      <style>{CARD_STYLES}</style>
      <section className="s110-card-shell">
        <header className="s110-card-head" data-static="">
          <span className="s110-card-icon" aria-hidden="true">
            <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round">
              <path d="M6 10.5v-8" /><path d="M2.6 5.6 6 2.2l3.4 3.4" /><path d="M1.5 1h9" />
            </svg>
          </span>
          <span className="s110-card-title">{title}</span>
          <span className="s110-card-where" title={where}>→ {where}</span>
          <time className="s110-card-time">{clockOf(at)}</time>
        </header>
        <div className="s110-card-body">
          {text === ''
            ? <div className="s110-card-empty">没有正文。</div>
            : (
                <div
                  className="s110-card-text"
                  data-openable={worthOpening(text) ? '' : undefined}
                  onClick={worthOpening(text) ? () => { setOpened({ title: title + ' · ' + clockOf(at), text }) } : undefined}
                >
                  {text}
                </div>
              )}
          <div className="s110-card-facts">
            {sent && <Fact tone="good">已送达</Fact>}
            {failed && <Fact tone="bad">{result?.reason === undefined ? '没发出去' : '没发出去 · ' + result.reason}</Fact>}
            {(props.phase ?? block.phase) !== 'result' && <Fact tone="warn">发送中</Fact>}
            {result?.receipt?.messageId !== undefined && <Fact>{result.receipt.messageId}</Fact>}
            {args.attachments !== undefined && args.attachments.length > 0 && (
              <Fact>{'附件 ' + String(args.attachments.length)}</Fact>
            )}
            {failed && result?.message !== undefined && <Fact tone="bad">{result.message}</Fact>}
          </div>
        </div>
      </section>
      <ContentDialog opened={opened} onClose={() => { setOpened(null) }} />
    </article>
  )
}
