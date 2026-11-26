import type { PanelBot } from '../contract.ts'
import { fetchBots } from './api.ts'
import { errorMessage } from './error.ts'

interface BotSelectionOptions {
  load(signal: AbortSignal): Promise<readonly PanelBot[]>
  readSelection(): string | undefined
  writeSelection(id: string | undefined): void
  listenLocation(listener: () => void): () => void
  intervalMs: number
}

interface BotSelectionSnapshot {
  readonly bots: readonly PanelBot[]
  readonly selected: string | undefined
  readonly unavailable: string | undefined
  readonly loading: boolean
  readonly error: string | undefined
}

export function createBotSelection(options: BotSelectionOptions) {
  let state: BotSelectionSnapshot = { bots: [], selected: undefined, unavailable: undefined, loading: true, error: undefined }
  let desired: string | undefined
  let request: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let unlisten: (() => void) | undefined
  const subscribers = new Set<() => void>()

  function publish(next: BotSelectionSnapshot): void {
    state = next
    for (const subscriber of subscribers) subscriber()
  }

  function reconcile(bots: readonly PanelBot[], unavailable = state.unavailable): void {
    const current = bots.find((bot) => bot.id === desired)
    if (desired !== undefined && current === undefined) unavailable = state.bots.find((bot) => bot.id === desired)?.name ?? desired
    desired = (current ?? bots.find((bot) => bot.id === 'default') ?? bots[0])?.id
    options.writeSelection(desired)
    publish({ bots, selected: desired, unavailable, loading: false, error: undefined })
  }

  async function poll(): Promise<void> {
    if (request !== undefined || subscribers.size === 0) return
    const controller = new AbortController()
    request = controller
    try {
      const bots = await options.load(controller.signal)
      if (!controller.signal.aborted) reconcile(bots)
    } catch (cause: unknown) {
      if (!controller.signal.aborted) publish({ ...state, loading: false, error: errorMessage(cause) })
    } finally {
      request = undefined
      if (subscribers.size > 0) timer = setTimeout(() => { void poll() }, controller.signal.aborted ? 0 : options.intervalMs)
    }
  }

  function onLocation(): void {
    desired = options.readSelection()
    if (!state.loading && state.error === undefined) reconcile(state.bots, undefined)
  }

  return {
    getSnapshot: (): BotSelectionSnapshot => state,
    subscribe(listener: () => void): () => void {
      subscribers.add(listener)
      if (subscribers.size === 1) {
        desired = options.readSelection() ?? desired
        if (!state.loading && state.error === undefined && state.bots.some((bot) => bot.id === desired)) reconcile(state.bots)
        unlisten = options.listenLocation(onLocation)
        void poll()
      }
      return () => {
        subscribers.delete(listener)
        if (subscribers.size > 0) return
        unlisten?.()
        clearTimeout(timer)
        request?.abort()
      }
    },
    select(id: string): void {
      if (!state.bots.some((bot) => bot.id === id)) return
      desired = id
      options.writeSelection(id)
      publish({ ...state, selected: id, unavailable: undefined })
    },
  }
}

export const botSelection = createBotSelection({
  load: fetchBots,
  readSelection: () => new URLSearchParams(window.location.search).get('botId') ?? undefined,
  writeSelection(id) {
    const url = new URL(window.location.href)
    if (id === undefined) url.searchParams.delete('botId')
    else if (url.searchParams.get('botId') !== id) url.searchParams.set('botId', id)
    if (url.href !== window.location.href) window.history.replaceState(window.history.state, '', url)
  },
  listenLocation(listener) {
    window.addEventListener('popstate', listener)
    return () => window.removeEventListener('popstate', listener)
  },
  intervalMs: 5000,
})
