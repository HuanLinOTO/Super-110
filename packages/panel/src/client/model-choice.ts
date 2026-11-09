/**
 * Model catalog lookups, kept out of the component that draws them.
 *
 * Two jobs, both testable without rendering: turn a stored row into the ids it
 * names, and turn those ids into the names a person reads. The rules worth
 * pinning ("an unknown route has no models", "a model without levels has no
 * effort") are the same rules the session's model selector obeys, because both
 * read the one host catalog.
 *
 * The row this reads is the harness's own `agent-default-model`, so the panel
 * shows the same value DSH uses when an agent has no explicit choice — there is
 * no second model setting for Super-110 to keep in step.
 *
 * @module @super110/panel/client/model-choice
 */

import type { ModelCatalog, ModelEffort, ModelInfo, ProviderInfo } from './api.ts'

/**
 * What the picker holds. An empty string means "follow the host default".
 *
 * `effort` is the short name for the config field `reasoningEffort`; `choiceFrom`
 * is the one place that knows the wire name.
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
