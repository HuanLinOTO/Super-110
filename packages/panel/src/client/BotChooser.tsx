import { useSyncExternalStore, type ReactElement } from 'react'
import { botSelection } from './bot-selection.ts'

const STYLES = `
.s110-bot-chooser { display: flex; flex-direction: column; height: 100%; min-height: 0; }
.s110-bot-picker { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding: 10px 24px; font: 13px/1.5 system-ui, sans-serif; }
.s110-bot-picker select { max-width: min(360px, 80vw); padding: 5px 8px; color: inherit; background: Canvas; border: 1px solid color-mix(in srgb, currentColor 25%, transparent); border-radius: 6px; }
.s110-bot-picker small { opacity: .65; overflow-wrap: anywhere; }
.s110-bot-body { flex: 1; min-height: 0; }
`

export function BotChooser({ render }: { render: (botId: string) => ReactElement }): ReactElement {
  const { bots, selected, unavailable, loading, error } = useSyncExternalStore(botSelection.subscribe, botSelection.getSnapshot)
  const bot = bots.find((item) => item.id === selected)
  return (
    <div className="s110-bot-chooser">
      <style>{STYLES}</style>
      <div className="s110-bot-picker">
        {bot !== undefined && (bots.length > 1
          ? <label>Bot{' '}<select value={bot.id} onChange={(event) => botSelection.select(event.currentTarget.value)}>
              {bots.map(({ id, name }) => <option key={id} value={id}>{name === id ? name : name + ' · ' + id}</option>)}
            </select></label>
          : <span>{bot.name} {bot.id !== bot.name && <small>{bot.id}</small>}</span>)}
        {loading && <span role="status">正在加载 Bot…</span>}
        {!loading && error === undefined && bots.length === 0 && <span>没有可用的 Bot</span>}
        {unavailable !== undefined && <span role="status">{unavailable} 已不可用。{bot === undefined ? '' : `已切换到 ${bot.name}。`}</span>}
        {error !== undefined && <span role="alert">{error}</span>}
      </div>
      {selected !== undefined && <div className="s110-bot-body">{render(selected)}</div>}
    </div>
  )
}
