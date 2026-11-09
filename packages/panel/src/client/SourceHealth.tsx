/**
 * The strip at the top of a source's settings section: is this adapter running.
 *
 * One row, because that is the whole question. The face and the dot answer
 * "connected as whom", and the two rates answer "is anything moving". It is
 * drawn even when there is nothing to report — a card that appeared only on
 * failure would be missing exactly when somebody opens the page to look for it.
 *
 * @module @super110/panel/client/SourceHealth
 */

import type { ReactElement } from 'react'
import type { SourceHealth } from './api.ts'

/** The second line: what kind of adapter, and where it points. */
function metaOf(health: SourceHealth): string {
  const endpoint = health.status?.endpoint
  return endpoint === undefined || endpoint === '' ? health.kind + ' · ' + health.instance : health.kind + ' · ' + endpoint
}

/** One instance's row. */
function Row({ health }: { readonly health: SourceHealth }): ReactElement {
  const status = health.status
  const name = status?.self?.name ?? status?.self?.id ?? health.instance
  const avatar = status?.self?.avatar
  return (
    <div className="s110-source">
      <span className="s110-source-face">
        {avatar === undefined ? null : <img src={avatar} alt="" />}
        <i className="s110-dot" data-link={status?.link ?? 'down'} />
      </span>
      <span className="s110-source-id">
        <b>{name}</b>
        <small>{status?.detail ?? metaOf(health)}</small>
      </span>
      <span className="s110-source-rate">
        <span>↑ {status?.outboundPerMinute ?? 0}/min</span>
        <span>↓ {status?.inboundPerMinute ?? 0}/min</span>
      </span>
    </div>
  )
}

/**
 * Draw every live instance of one source kind.
 *
 * @param props - the kind this section owns, and the sources the host reported.
 * @returns the rows, or a single row saying there is no connection at all.
 */
export function SourceHealthCard({ kind, sources }: {
  readonly kind: string
  readonly sources: readonly SourceHealth[]
}): ReactElement {
  const rows = sources.filter((health) => health.kind === kind)
  if (rows.length === 0) {
    return (
      <div className="s110-source">
        <span className="s110-source-face"><i className="s110-dot" data-link="down" /></span>
        <span className="s110-source-id"><b>未连接</b><small>{kind}</small></span>
      </div>
    )
  }
  return <>{rows.map((health) => <Row key={health.kind + '/' + health.instance} health={health} />)}</>
}
