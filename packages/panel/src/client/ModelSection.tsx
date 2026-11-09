/**
 * The model section: what the bot runs on, said rather than chosen.
 *
 * The row is the harness's own `agent-default-model` — the value every agent
 * without an explicit choice inherits. It has exactly one writer already: the
 * model selector in a session saves its pick as the default, so anything drawn
 * here would be a second writer of the same row. Worse, it would be the writer
 * that cannot show what a provider contributes to that selector.
 *
 * @module @super110/panel/client/ModelSection
 */

import type { ReactElement } from 'react'
import type { ModelCatalog } from './api.ts'
import { choiceFrom, effortsOf, modelLabel, modelOf, providerLabel } from './model-choice.ts'
import { MODEL_NS } from './names.ts'
import type { SectionProps } from './sections.ts'

/** An id the catalog does not know still has to render as something. */
function named(id: string): string {
  return id === '' ? '默认' : id
}

/** One name and its value, on the two-column grid the forms use. */
function ValueRow({ label, value }: { readonly label: string; readonly value: string }): ReactElement {
  return (
    <div className="s110-field">
      <div className="s110-label">
        <div className="s110-head">
          <span className="s110-name">{label}</span>
        </div>
      </div>
      <div className="s110-control">
        <span className="s110-value">{value}</span>
      </div>
    </div>
  )
}

/**
 * Draw the model section.
 *
 * @param props - the section, and the host catalog that turns ids into names.
 * @returns the read-only card.
 */
export function ModelSection({ section, catalog }: SectionProps): ReactElement {
  const entry = section.entries.find((candidate) => candidate.ns === MODEL_NS)
  // The section exists because that row does; an empty one would mean the host
  // listed the section without the row, which is drawn rather than hidden so it
  // can be seen and fixed.
  if (entry === undefined) return <div className="s110-empty">没有可编辑的配置</div>
  const choice = choiceFrom(entry.value)
  const route: ModelCatalog | undefined = catalog
  const provider = route?.providers.find((candidate) => candidate.id === choice.provider)
  const model = modelOf(route, choice.provider, choice.model)
  const effort = effortsOf(route, choice.provider, choice.model)
    .find((candidate) => candidate.id === choice.effort)

  return (
    <section className="s110-card">
      <header>
        <span className="s110-sub">会话里用模型选择器选一次，这里就是默认</span>
        <span className="s110-spacer" />
      </header>
      <div className="s110-form">
        <ValueRow label="服务商" value={provider === undefined ? named(choice.provider) : providerLabel(provider)} />
        <ValueRow label="模型" value={model === undefined ? named(choice.model) : modelLabel(model)} />
        {choice.effort === ''
          ? null
          : <ValueRow label="思考等级" value={effort === undefined ? choice.effort : effort.name} />}
      </div>
    </section>
  )
}
