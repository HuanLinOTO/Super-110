import { useEffect, useState, type ReactElement } from 'react'
import { fetchBots } from './api.ts'

export function BotChooser({ render }: { render: (botId: string) => ReactElement }): ReactElement {
  const [bots, setBots] = useState<readonly string[]>([])
  const [selected, setSelected] = useState<string | undefined>(undefined)
  const [error, setError] = useState<string | undefined>(undefined)
  useEffect(() => {
    let active = true
    const load = (): void => {
      void fetchBots().then((next) => {
        if (!active) return
        setBots(next)
        setError(undefined)
      }).catch((cause: unknown) => {
        if (active) setError(cause instanceof Error ? cause.message : String(cause))
      })
    }
    load()
    const timer = setInterval(load, 5000)
    return () => { active = false; clearInterval(timer) }
  }, [])
  const botId = selected !== undefined && bots.includes(selected) ? selected
    : bots.includes('default') ? 'default' : bots[0]
  return (
    <>
      {bots.length > 1 && (
        <label>
          Bot{' '}
          <select value={botId} onChange={(event) => setSelected(event.currentTarget.value)}>
            {bots.map((id) => <option key={id} value={id}>{id}</option>)}
          </select>
        </label>
      )}
      {error !== undefined && <p role="alert">{error}</p>}
      {botId !== undefined && render(botId)}
    </>
  )
}
