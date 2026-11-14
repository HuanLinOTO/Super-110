/**
 * The parts every custom card in this plugin shares.
 *
 * Two things a transcript card needs and the shell does not hand out: a clock
 * that reads the same way the shell's own rows do, and a way to show what a
 * clamped body hid without growing the row. The rest — what a card says — is
 * the card's own business.
 *
 * @module @super110/panel/client/card-parts
 */

import { useEffect } from 'react'
import type { ReactElement, ReactNode } from 'react'

/** `HH:MM` on the reader's own clock. */
export function clockOf(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return pad(date.getHours()) + ':' + pad(date.getMinutes())
}

/** One body a person asked to read in full. */
export interface Opened {
  readonly title: string
  readonly text: string
}

/**
 * Whether a body is worth a dialog.
 *
 * Below this a dialog is a second window showing the same three words; above it
 * the row cannot show the text and the dialog is the only way to read it.
 *
 * @param text - the body as it would be drawn.
 * @returns true when the body will be clamped or broken across lines.
 */
export function worthOpening(text: string): boolean {
  return text.length > 140 || text.includes('\n')
}

/** The dialog a clamped body opens. */
export function ContentDialog({ opened, onClose }: { readonly opened: Opened | null; readonly onClose: () => void }): ReactElement | null {
  useEffect(() => {
    if (opened === null) return
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => { window.removeEventListener('keydown', onKey) }
  }, [opened, onClose])

  if (opened === null) return null
  return (
    <div className="s110-card-scrim" onClick={onClose}>
      <div className="s110-card-dialog" onClick={(event) => { event.stopPropagation() }}>
        <header className="s110-card-dialoghead">
          <span>{opened.title}</span>
          <button type="button" className="s110-card-dialogclose" onClick={onClose} aria-label="关闭">✕</button>
        </header>
        <pre className="s110-card-dialogtext">{opened.text}</pre>
      </div>
    </div>
  )
}

/** The chevron a collapsible card turns. */
export function Chevron({ open }: { readonly open: boolean }): ReactElement {
  return (
    <svg
      className="s110-card-chevron"
      data-open={open ? '' : undefined}
      viewBox="0 0 12 12"
      width="12"
      height="12"
      aria-hidden="true"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M3 4.5 6 7.5l3-3" />
    </svg>
  )
}

/**
 * One tool call as the shell hands it to a keyed `tool.call.toolview` seat.
 *
 * Every field is optional because a call passes through three states in this
 * window: streaming (arguments arrive as a partial string on the call itself),
 * settled (the head is backfilled into `call`), and truncated away (no
 * arguments at all). A card reads what its phase has.
 */
export interface ToolCall {
  readonly phase?: string
  /** Present while the call is starting; the settled node keeps it under `call`. */
  readonly argsRaw?: string
  /** The settled node's backfilled head; null when the window cut the call away. */
  readonly call?: { readonly name?: string; readonly argsRaw?: string } | null
  readonly args?: unknown
  readonly time?: number
  readonly content?: readonly { readonly type?: string; readonly text?: string }[]
  readonly isError?: boolean
}

/**
 * The arguments, from whichever stage has them.
 *
 * Every shape check here guards a real stage rather than a hypothetical one: a
 * call whose arguments are still streaming parses as nothing, and one recovered
 * from a truncated window arrives without them at all. Throwing instead would
 * take the card out of the transcript entirely, which is a worse answer than a
 * card that admits it does not know yet.
 *
 * @param block - the call data of the current phase.
 * @returns the arguments, or an empty object when this phase has none.
 */
export function argsOf<T extends object = Record<string, unknown>>(block: ToolCall): T {
  // Two places, because the two phases keep them differently: a running call has
  // the raw string on itself, and a settled one has backfilled the head into
  // `call`. Reading only the first is why every finished card once said "no body".
  for (const raw of [block.argsRaw, block.call?.argsRaw]) {
    if (typeof raw !== 'string' || raw === '') continue
    try {
      const parsed: unknown = JSON.parse(raw)
      if (typeof parsed === 'object' && parsed !== null) return parsed as T
    } catch {
      // Still streaming; try the next source.
    }
  }
  if (typeof block.args === 'object' && block.args !== null) return block.args as T
  return {} as unknown as T
}

/**
 * The tool's answer, flattened out of its text blocks.
 *
 * @param block - the settled call.
 * @returns the parsed answer, or `{ message }` when it was not JSON.
 */
export function resultOf<T extends object = Record<string, unknown>>(block: ToolCall): T {
  const content: unknown = block.content
  if (!Array.isArray(content)) return {} as unknown as T
  const text = content
    .filter((entry: unknown): entry is { type?: unknown; text?: unknown } => typeof entry === 'object' && entry !== null)
    .filter((entry) => entry.type === 'text' && typeof entry.text === 'string')
    .map((entry) => String(entry.text))
    .join('')
  if (text === '') return {} as unknown as T
  try {
    const parsed: unknown = JSON.parse(text)
    return (typeof parsed === 'object' && parsed !== null ? parsed : { message: text }) as unknown as T
  } catch {
    return { message: text } as unknown as T
  }
}

/** One small fact drawn as a pill at the bottom of a card. */
export function Fact({ children, tone }: { readonly children: ReactNode; readonly tone?: string }): ReactElement {
  return <span className="s110-card-fact" data-tone={tone}>{children}</span>
}
