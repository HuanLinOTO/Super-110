/**
 * The left-sidebar entry for the Super-110 panel.
 *
 * An entry is navigation, not content: this is only the icon the shell renders
 * in its rail. The page it opens is registered under the same id on the
 * `main` slot, which is how the shell knows where to go.
 *
 * @module @super110/panel/client/PanelIcon
 */

import type { ReactElement } from 'react'

export interface PanelIconProps {
  readonly size?: number
  readonly active?: boolean
}

/** A cat's head: 110 is 十一灵, and the shell already has enough gears. */
export function PanelIcon({ size = 16, active = false }: PanelIconProps): ReactElement {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      style={{ opacity: active ? 1 : 0.72 }}
    >
      <path
        d="M3 6.2 2.2 2.6l3.1 1.8a7 7 0 0 1 5.4 0l3.1-1.8-.8 3.6a4.6 4.6 0 0 1 .6 2.3c0 2.6-2.3 4.3-5.6 4.3S2.4 11.1 2.4 8.5c0-.8.2-1.6.6-2.3Z"
        stroke="currentColor"
        strokeWidth="1.2"
        strokeLinejoin="round"
      />
      <circle cx="6.1" cy="8" r=".85" fill="currentColor" />
      <circle cx="9.9" cy="8" r=".85" fill="currentColor" />
    </svg>
  )
}
