/**
 * The strip at the top of a source's settings section: is this adapter running.
 *
 * One row per instance, because that is the whole question. The face and the
 * dot answer "connected as whom", the two rates answer "is anything moving", and
 * the button answers "and if it is not, what now".
 *
 * It draws nothing on a section that is not an adapter: the wildcard claims every
 * section's header, so the decision about whether this is one of ours has to live
 * here rather than in the registration.
 *
 * @module @super110/panel/client/SourceHealth
 */

import type { ReactElement } from 'react'
import type { SourceHealth, SourceKind } from './api.ts'

/** The second line: what kind of adapter, and where it points. */
function metaOf(health: SourceHealth): string {
  const endpoint = health.status?.endpoint
  return endpoint === undefined || endpoint === '' ? health.kind + ' · ' + health.instance : health.kind + ' · ' + endpoint
}

/** One instance's row. */
function Row({ health, onReconnect }: {
  readonly health: SourceHealth
  readonly onReconnect: (kind: string, instance: string) => void
}): ReactElement {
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
      <button
        type="button"
        className="s110-source-retry"
        onClick={() => onReconnect(health.kind, health.instance)}
      >
        重连
      </button>
    </div>
  )
}

/**
 * Draw every instance of the source kind this section configures.
 *
 * @param props - the section being drawn, the sources the host reported, and the reconnect sink.
 * @returns the rows, one "not connected" row, or nothing when the section is not an adapter.
 */
export function SourceHealthCard({ sectionId, sources, kinds, onReconnect }: {
  readonly sectionId: string
  readonly sources: readonly SourceHealth[]
  readonly kinds: readonly SourceKind[]
  readonly onReconnect: (kind: string, instance: string) => void
}): ReactElement | null {
  const rows = sources.filter((health) => health.kind === sectionId)
  const declared = kinds.find((entry) => entry.kind === sectionId)
  // Nothing running is the interesting case, not the boring one: the adapter
  // registered a kind, so this section is ours, and an empty page would leave
  // somebody wondering whether their credentials were even read.
  if (rows.length === 0) {
    if (declared === undefined) return null
    const instance = declared.instances[0] ?? 'default'
    return (
      <div className="s110-source">
        <span className="s110-source-face"><i className="s110-dot" data-link="down" /></span>
        <span className="s110-source-id"><b>未连接</b><small>{sectionId} · {instance}</small></span>
        <button type="button" className="s110-source-retry" onClick={() => onReconnect(sectionId, instance)}>
          重连
        </button>
      </div>
    )
  }
  return <>{rows.map((health) => (
    <Row key={health.kind + '/' + health.instance} health={health} onReconnect={onReconnect} />
  ))}</>
}
