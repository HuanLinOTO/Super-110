/**
 * Model selection as arithmetic, not as a component.
 *
 * The picker has one job beyond drawing selects: turn a change into the exact
 * patch fields that change touched. Keeping that derivation here lets the rule
 * ("provider change resets the model", "effort only exists when the model
 * publishes levels") be tested without rendering anything.
 *
 * The row this reads is the harness's own `agent-default-model`, so the panel
 * edits the same value DSH uses when an agent has no explicit choice — there is
 * no second model setting for Super-110 to keep in step.
 *
 * @module @super110/panel/client/model-choice
 */

import type { ModelCatalog, ModelEffort, ModelInfo, ProviderInfo } from './api.ts'

/**
 * What the picker holds. An empty string means "follow the host default".
 *
 * `effort` is the control's name for the config field `reasoningEffort`; the
 * shorter name keeps the component readable, and the patch builder is the one
 * place that knows the wire name.
 */
export interface ModelChoice {
  readonly provider: string
  readonly model: string
  readonly effort: string
}

/** Read a value object as a choice. */
function text(raw: unknown): string {
  return typeof raw === 'string' ? raw : ''
}

/**
 * The choice a stored value already makes.
 *
 * @param value - the `agent-default-model` entry value.
 * @returns provider, model and reasoning effort.
 */
export function choiceFrom(value: unknown): ModelChoice {
  const record = value !== null && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  return {
    provider: text(record['provider']),
    model: text(record['model']),
    effort: text(record['reasoningEffort']),
  }
}

/**
 * The models a provider route offers.
 *
 * @param catalog - the host catalog.
 * @param provider - provider id, empty for "follow the default".
 * @returns the route's models, empty when the route is unknown.
 */
export function modelsOf(catalog: ModelCatalog | undefined, provider: string): readonly ModelInfo[] {
  if (catalog === undefined || provider === '') return []
  const hit = catalog.providers.find((entry) => entry.id === provider)
  return hit === undefined ? [] : hit.models
}

/** The model record a choice points at, when the catalog knows it. */
export function modelOf(catalog: ModelCatalog | undefined, provider: string, model: string): ModelInfo | undefined {
  return modelsOf(catalog, provider).find((entry) => entry.id === model)
}

/**
 * The reasoning levels the chosen model publishes.
 *
 * Empty means the model has no reasoning seat, so no effort control is drawn —
 * an empty select would offer a choice the model cannot take.
 *
 * @param catalog - the host catalog.
 * @param provider - provider id.
 * @param model - model id.
 * @returns the levels, in the order the catalog lists them.
 */
export function effortsOf(
  catalog: ModelCatalog | undefined,
  provider: string,
  model: string,
): readonly ModelEffort[] {
  return modelOf(catalog, provider, model)?.efforts ?? []
}

/** A provider's display name, falling back to its id. */
export function providerLabel(provider: ProviderInfo): string {
  return provider.name === '' ? provider.id : provider.name
}

/** A model's display name, falling back to its id. */
export function modelLabel(model: ModelInfo): string {
  return model.name === '' ? model.id : model.name
}

/**
 * The patch one choice change produces.
 *
 * Writing only the changed fields is what keeps the row's other values intact:
 * an untouched `model` must not be re-sent when only the effort moved.
 *
 * @param before - the choice the form was built from.
 * @param after - the choice as edited.
 * @returns the fields that differ.
 */
export function choicePatch(before: ModelChoice, after: ModelChoice): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  if (before.provider !== after.provider) patch['provider'] = after.provider
  if (before.model !== after.model) patch['model'] = after.model
  if (before.effort !== after.effort) patch['reasoningEffort'] = after.effort
  return patch
}
