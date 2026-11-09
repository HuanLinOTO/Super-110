/**
 * The model section: three linked selects on the harness's own row.
 *
 * A section of its own rather than a field of the bot row because the row it
 * edits is `agent-default-model` — the same value DSH uses when an agent has no
 * explicit choice, so there is exactly one model picker in the deployment.
 *
 * @module @super110/panel/client/ModelSection
 */

import { useState } from 'react'
import type { ReactElement } from 'react'
import type { ConfigEntry, ModelCatalog } from './api.ts'
import { saveSettings } from './api.ts'
import { ModelPicker } from './ModelPicker.tsx'
import { choiceFrom, choicePatch, type ModelChoice } from './model-choice.ts'
import { MODEL_NS, rowLabel } from './names.ts'
import type { SectionProps } from './sections.ts'

/** The one row this section edits, drawn by a picker instead of three text boxes. */
function ModelCard({
  entry,
  catalog,
  onReload,
}: {
  readonly entry: ConfigEntry
  readonly catalog: ModelCatalog | undefined
  readonly onReload: () => void
}): ReactElement {
  const [choice, setChoice] = useState<ModelChoice>(() => choiceFrom(entry.value))
  const [note, setNote] = useState<string | undefined>(undefined)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const patch = choicePatch(choiceFrom(entry.value), choice)
  const changed = Object.keys(patch).length > 0

  const save = async (): Promise<void> => {
    setBusy(true)
    setNote(undefined)
    try {
      const result = await saveSettings(entry.ns, patch, entry.revision)
      setFailed(!result.ok && !result.conflict)
      if (result.ok) setNote('已保存')
      else setNote(result.message)
      // A conflict means someone else already wrote this row: their value is the
      // newer truth, so reload instead of pushing our patch over it.
      if (result.ok || result.conflict) onReload()
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="s110-card">
      <header>
        <span className="s110-spacer" />
        {note === undefined ? null : <span className={failed ? 's110-error' : 's110-sub'}>{note}</span>}
        <button
          className="s110-save"
          type="button"
          aria-label={'保存 ' + rowLabel(entry.ns)}
          disabled={!changed || busy}
          onClick={() => void save()}
        >
          {busy ? '保存中' : '保存'}
        </button>
      </header>
      <ModelPicker catalog={catalog} value={choice} onChange={setChoice} />
      {/* The row is the harness's default, so this is the one place where the
          answer to "which model is the bot" is decided. Saying so costs one
          line; leaving it out costs a person a search through the patch file. */}
      <p className="s110-hint">十一灵和它的工人都跑在这条路由上；工人的思考等级在「机器人」里调。</p>
    </section>
  )
}

/**
 * Draw the model section.
 *
 * @param props - the section, the catalog and the reload sink.
 * @returns the picker card.
 */
export function ModelSection({ section, catalog, onReload }: SectionProps): ReactElement {
  const entry = section.entries.find((candidate) => candidate.ns === MODEL_NS)
  // The section exists because that row does; an empty one would mean the host
  // listed the section without the row, which is drawn rather than hidden so it
  // can be seen and fixed.
  if (entry === undefined) return <div className="s110-empty">没有可编辑的配置</div>
  return <ModelCard entry={entry} catalog={catalog} onReload={onReload} />
}
