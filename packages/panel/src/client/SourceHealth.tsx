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
function Row({ health, onReconnect, unavailable = false }: {
  readonly health: SourceHealth
  readonly onReconnect: (kind: string, instance: string) => void
  readonly unavailable?: boolean
}): ReactElement {
  const status = health.status
  const name = unavailable ? '未连接' : status?.self?.name ?? status?.self?.id ?? health.instance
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
 * @returns the rows, or nothing when the section is not an adapter.
 */
export function SourceHealthCard({ sectionId, sources, kinds, onReconnect }: {
  readonly sectionId: string
  readonly sources: readonly SourceHealth[]
  readonly kinds: readonly SourceKind[]
  readonly onReconnect: (kind: string, instance: string) => void
}): ReactElement | null {
  const rows = new Map(sources.filter((health) => health.kind === sectionId).map((health) => [health.instance, health]))
  const declared = kinds.find((entry) => entry.kind === sectionId)
  if (rows.size === 0 && declared === undefined) return null
  const instances = new Set([...(declared?.instances ?? []), ...rows.keys()])
  if (instances.size === 0) instances.add('default')
  return <>{[...instances].map((instance) => (
    <Row
      key={instance}
      health={rows.get(instance) ?? { kind: sectionId, instance }}
      unavailable={!rows.has(instance)}
      onReconnect={onReconnect}
    />
  ))}</>
}
