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

/** One small fact drawn as a pill at the bottom of a card. */
export function Fact({ children, tone }: { readonly children: ReactNode; readonly tone?: string }): ReactElement {
  return <span className="s110-card-fact" data-tone={tone}>{children}</span>
}
