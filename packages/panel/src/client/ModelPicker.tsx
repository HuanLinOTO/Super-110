/**
 * Route, model and reasoning as three linked selects.
 *
 * Linked rather than three independent fields because the levels belong to the
 * model and the model belongs to the route: a value kept across a change of
 * parent would be a choice the new parent cannot honour, so the children reset
 * when the parent moves.
 *
 * @module @super110/panel/client/ModelPicker
 */

import type { ReactElement } from 'react'
import type { ModelCatalog } from './api.ts'
import {
  effortsOf,
  modelLabel,
  modelsOf,
  providerLabel,
  type ModelChoice,
} from './model-choice.ts'

export interface ModelPickerProps {
  readonly catalog: ModelCatalog | undefined
  readonly value: ModelChoice
  /** The card owns the save button, so the picker only reports the choice. */
  readonly onChange: (next: ModelChoice) => void
}

/** Keep the effort only when the newly chosen model publishes it. */
function keepEffort(
  catalog: ModelCatalog | undefined,
  provider: string,
  model: string,
  effort: string,
): string {
  if (effort === '') return ''
  return effortsOf(catalog, provider, model).some((entry) => entry.id === effort) ? effort : ''
}

/**
 * Draw the picker.
 *
 * The effort select is absent while the chosen model publishes no levels: an
 * empty select would offer a choice the model cannot take.
 *
 * @param props - catalog, the current choice, and the change sink.
 * @returns the three linked controls.
 */
export function ModelPicker({ catalog, value, onChange }: ModelPickerProps): ReactElement {
  const providers = catalog?.providers ?? []
  const models = modelsOf(catalog, value.provider)
  const efforts = effortsOf(catalog, value.provider, value.model)

  return (
    <div className="s110-form">
      <label className="s110-field">
        <span className="s110-label">服务商</span>
        <select
          className="s110-input"
          value={value.provider}
          onChange={(event) => {
            // The model and its levels belong to the route, so both reset with it.
            onChange({ provider: event.currentTarget.value, model: '', effort: '' })
          }}
        >
          <option value="">默认</option>
          {providers.map((provider) => (
            <option key={provider.id} value={provider.id}>{providerLabel(provider)}</option>
          ))}
        </select>
      </label>
      <label className="s110-field">
        <span className="s110-label">模型</span>
        <select
          className="s110-input"
          value={value.model}
          onChange={(event) => {
            const model = event.currentTarget.value
            onChange({
              provider: value.provider,
              model,
              effort: keepEffort(catalog, value.provider, model, value.effort),
            })
          }}
        >
          <option value="">默认</option>
          {models.map((model) => (
            <option key={model.id} value={model.id}>{modelLabel(model)}</option>
          ))}
        </select>
      </label>
      {efforts.length === 0 ? null : (
        <label className="s110-field">
          <span className="s110-label">思考</span>
          <select
            className="s110-input"
            value={value.effort}
            onChange={(event) => onChange({ ...value, effort: event.currentTarget.value })}
          >
            <option value="">默认</option>
            {efforts.map((effort) => (
              <option key={effort.id} value={effort.id}>{effort.name}</option>
            ))}
          </select>
        </label>
      )}
    </div>
  )
}
