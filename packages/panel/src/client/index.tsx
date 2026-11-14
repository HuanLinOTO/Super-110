/**
 * The browser half of @super110/panel: one sidebar entry, one page.
 *
 * The page talks to its own server half over the same origin (/super110/api/*),
 * so there is no RPC plumbing and no second source of truth: the host side
 * already serves exactly the JSON this page renders.
 *
 * @module @super110/panel/client
 */

import type { Context } from '@deepseek-ai/cordis'
import { DispatchCard } from './DispatchCard.tsx'
import { FlowView } from './FlowView.tsx'
import { ReplyCard } from './ReplyCard.tsx'
import { TriggerCard } from './TriggerCard.tsx'
import { MODEL_SECTION_ID } from './names.ts'
import { ModelSection } from './ModelSection.tsx'
import { PanelIcon } from './PanelIcon.tsx'
import { PanelPage } from './PanelPage.tsx'
import { ANY_SECTION, registerSection, registerSectionHeader } from './sections.ts'
import { SourceHealthCard } from './SourceHealth.tsx'

/** One id, used for both the rail entry and the page it opens. */
export const PANEL_ID = 'super110'

/** The conversation tab id; kept clear of the shell's own `chat`/`trajectory`/`stats`. */
export const FEED_VIEW_ID = 'super110-messages'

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

  // The model section draws itself: the row it shows is the harness's own
  // default-model row, and the catalog knows the names the ids stand for.
  // Claimed here, at apply time, so the settings page always finds it: the
  // claim lives in this package, which is the only thing that can write the
  // page's own map.
  ctx.effect(() => registerSection(MODEL_SECTION_ID, ModelSection))

  // An adapter's page opens with its own health: "is it running" is the question
  // that brought someone here, and it is answerable before any field is read.
  //
  // Registered for every section, not for a list of known adapter ids: a list
  // would need an edit here every time a platform is added, and the first one to
  // be forgotten would be the one somebody is debugging. The card decides for
  // itself whether the section it was handed belongs to a source kind.
  ctx.effect(() => registerSectionHeader(ANY_SECTION, (props) => (
    <SourceHealthCard
      sectionId={props.section.id}
      sources={props.sources}
      kinds={props.kinds}
      onReconnect={props.onReconnect}
    />
  )))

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
  // Two seats inside the shell's own transcript, taken by key.
  //
  // The trigger card replaces the generic "execution requested" notice for
  // every wake. That is a wider seat than this package needs, and it is taken
  // deliberately: the shell's card can only name the fact that something woke
  // the agent, while Super-110 records the whole address on the message it
  // injects. Producers other than this one keep their summary line and their
  // body, so nothing disappears that used to be there.
  ctx.effect(() =>
    slots.inject('conversation.chat.node', () =>
      slots.register({ name: 'conversation.chat.node', key: 'turn-trigger' }, TriggerCard),
    ),
  )
  // Only these tools' cards. A wire name nothing claims keeps the generic row,
  // so every other tool in the session draws exactly as it did before.
  ctx.effect(() =>
    slots.inject('tool.call.toolview', () => {
      const reply = slots.register({ name: 'tool.call.toolview', key: 'super110_reply' }, ReplyCard)
      const dispatch = slots.register({ name: 'tool.call.toolview', key: 'super110_dispatch' }, DispatchCard)
      return () => { reply(); dispatch() }
    }),
  )
  // The third tab of a conversation. Chat and Trajectory both answer questions
  // about the model; neither can say whether a word ever reached the platform,
  // because neither of them sees a platform. The ledger is the only source that
  // knows, so this is the only view that can draw it.
  ctx.effect(() =>
    slots.inject('conversation.view', () =>
      slots.register(
        { name: 'conversation.view', id: FEED_VIEW_ID, order: 20, label: () => '消息' },
        FlowView,
      ),
    ),
  )
}
