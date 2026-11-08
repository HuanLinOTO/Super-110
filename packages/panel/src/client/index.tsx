/**
 * The browser half of @super110/panel: one sidebar entry, one page.
 *
 * The page talks to its own server half over the same origin (`/super110/api/*`),
 * so there is no RPC plumbing and no second source of truth: the host side
 * already serves exactly the JSON this page renders.
 *
 * @module @super110/panel/client
 */

import type { Context } from '@deepseek-ai/cordis'
import { PanelIcon } from './PanelIcon.tsx'
import { PanelPage } from './PanelPage.tsx'

/** One id, used for both the rail entry and the page it opens. */
export const PANEL_ID = 'super110'

/** `slots` is all this half needs from the shell. */
export const inject = ['slots']

/**
 * The slot service as this half uses it.
 *
 * Declared structurally rather than imported: the slot map is merged by the
 * sidebar package, and dragging that type surface in would make this package
 * fail to build whenever the shell reorganizes its client packages. A wrong
 * registration still fails loudly in the browser.
 */
interface SlotService {
  inject(name: string, body: () => () => void): () => void
  register(options: Record<string, unknown>, component: unknown): () => void
}

export function apply(ctx: Context): void {
  // Read off the context structurally: the `slots` service is declared by the
  // shell's client packages, and importing that declaration would tie this half
  // to their internal file layout.
  const slots = (ctx as unknown as { slots: SlotService }).slots
  const label = (): string => '十一灵'

  ctx.effect(() =>
    slots.inject('main', () =>
      slots.register({ name: 'main', key: PANEL_ID, label }, PanelPage),
    ),
  )
  ctx.effect(() =>
    slots.inject('sidebar.panellist', () =>
      slots.register({ name: 'sidebar.panellist', id: PANEL_ID, order: 30, label }, PanelIcon),
    ),
  )
}
