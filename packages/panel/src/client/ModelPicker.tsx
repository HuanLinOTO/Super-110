/**
 * Route, model and reasoning as three linked selects.
 *
 * Linked rather than three independent fields because the levels belong to the
 * model and the model belongs to the route: a value kept across a change of
 * parent would be a choice the new parent cannot honour, so the children reset
 * when the parent moves.
 *
 * Drawn as the same field three lines the schema-driven form uses — name and
 * type, control, nothing else — so the model page and the bot page read as one
 * page with different contents.
 *
 * @module @super110/panel/client/ModelPicker
 */

import { useId } from 'react'
import type { ReactElement, ReactNode } from 'react'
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

/** One select with the form's field layout: name and type above, control below. */
function SelectField({
  label,
  value,
  onChange,
  children,
}: {
  readonly label: string
  readonly value: string
  readonly onChange: (next: string) => void
  readonly children: ReactNode
}): ReactElement {
  const id = useId()
  return (
    <div className="s110-field">
      <div className="s110-head">
        <label className="s110-name" htmlFor={id}>{label}</label>
        <span className="s110-spacer" />
        <span className="s110-type">枚举</span>
      </div>
      <select id={id} className="s110-input" value={value} onChange={(event) => onChange(event.currentTarget.value)}>
        {children}
      </select>
    </div>
  )
}

/**
 * Draw the picker.
 *
 * The effort select is absent while the chosen model publishes no levels: an
 * empty select would offer a choice the model cannot take.
 *
 * @param props - catalog, the current choice, and the change sink.
 * @returns the linked controls.
 */
export function ModelPicker({ catalog, value, onChange }: ModelPickerProps): ReactElement {
  const providers = catalog?.providers ?? []
  const models = modelsOf(catalog, value.provider)
  const efforts = effortsOf(catalog, value.provider, value.model)

  return (
    <div className="s110-form">
      <section className="s110-block">
        <SelectField
          label="服务商"
          value={value.provider}
          onChange={(provider) => {
            // The model and its levels belong to the route, so both reset with it.
            onChange({ provider, model: '', effort: '' })
          }}
        >
          <option value="">默认</option>
          {providers.map((provider) => (
            <option key={provider.id} value={provider.id}>{providerLabel(provider)}</option>
          ))}
        </SelectField>
        <SelectField
          label="模型"
          value={value.model}
          onChange={(model) => {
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
        </SelectField>
        {efforts.length === 0 ? null : (
          <SelectField
            label="思考"
            value={value.effort}
            onChange={(effort) => onChange({ ...value, effort })}
          >
            <option value="">默认</option>
            {efforts.map((effort) => (
              <option key={effort.id} value={effort.id}>{effort.name}</option>
            ))}
          </SelectField>
        )}
      </section>
    </div>
  )
}
