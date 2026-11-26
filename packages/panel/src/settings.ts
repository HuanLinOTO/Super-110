/**
 * The settings page's server half: config rows, named sections, model catalog.
 *
 * Config is read from the host's config editor and written through it. That is
 * not a convenience: the profile's `cordis.patch.yml` is the one document DSH
 * starts from, and the editor is the only writer that validates a candidate with
 * the row's own schema, takes the file lock, writes atomically, and reloads the
 * row so the change takes effect. A panel-side copy of any of those steps would
 * be a second, weaker writer over the same file.
 *
 * What this module adds on top is the part the host has no concept of —
 * *grouping* — so eleven rows read as three sections, and *masking*, so a config
 * form can be served to a browser without handing it the access token.
 *
 * @module @super110/panel/settings
 */

import { createHash } from 'node:crypto'
import { errorMessage } from '@super110/core'
import type {
  AgentPresetService,
  ConfigEditorService,
  ConfigRowEntry,
  ConfigRowState,
  LlmModelInfo,
  LlmService,
  PermissionPresetService,
} from './contract.ts'

/** What a masked secret looks like on the wire, and what a client sends back unchanged. */
export const SECRET_MASK = '********'

/**
 * One config row, prepared for the page.
 *
 * `value` is what is in effect today (inherited merged with the profile
 * override), `raw` is only the override, and `revision` fingerprints that
 * override so a stale form cannot overwrite a newer edit.
 */
export interface Row {
  /** Profile patch row id, e.g. `super110-core`. */
  readonly ns: string
  /** The row's name as the host shows it; falls back to `ns`. */
  readonly title?: string
  /** The row's Schemastery schema in its JSON form — what a form renders from. */
  readonly schema: unknown
  /** The value in effect, with `role('secret')` fields masked. */
  readonly value: unknown
  /** The profile override alone, which is what an edit rewrites. */
  readonly raw: unknown
  /** Optimistic-concurrency token derived from `raw`. */
  readonly revision: string
  /** Where the masked secrets sit in `value`, so a write can drop the masks again. */
  readonly secrets: readonly (readonly string[])[]
}

/**
 * A titled block of one row's fields.
 *
 * A row's own schema knows which fields exist but not what they are *for*: a
 * form built from it alone puts twenty-four inputs in one column and leaves the
 * reader to work out that five of them are timeouts. The grouping is a view
 * decision, so it lives where the view is claimed rather than in the schema.
 */
export interface SettingsGroup {
  /** Row id whose fields this block draws, for example `super110-core`. */
  readonly row: string
  readonly title: string
  /**
   * Top-level field names, in display order.
   *
   * A field left out is not lost: it lands in a trailing block of its own, so a
   * schema that grew a field still shows it before anybody edits this list.
   */
  readonly fields: readonly string[]
}

/** A named group of config rows. */
export interface SettingsSection {
  /** Stable id, also used as the DOM key on the page. */
  readonly id: string
  readonly title: string
  /** Ascending; ties keep registration order. Default 0. */
  readonly order?: number
  /** Row ids (`super110-core`) in the order the section shows them. */
  readonly entries: readonly string[]
  /** Rail block this entry belongs to; absent is the deployment's own block. */
  readonly group?: string
  /** Field blocks inside a row, in display order. Absent draws one flat column. */
  readonly groups?: readonly SettingsGroup[]
}

/** Where sections are announced. */
export interface SectionRegistry {
  /**
   * Claim a section.
   *
   * @param section - id, title, order and the row ids it groups.
   * @returns a disposer that withdraws the section.
   * @throws when the id is already taken: two claimers would lose one silently.
   */
  register(section: SettingsSection): () => void
  /** Every claimed section, in display order. */
  list(): readonly SettingsSection[]
}

/** One row of a section, reduced to what a form needs. */
export interface BuiltEntry {
  readonly ns: string
  readonly schema: unknown
  readonly value: unknown
  readonly revision: string
}

/** A section with its rows attached. */
export interface BuiltSection {
  readonly id: string
  readonly title: string
  readonly order: number
  /** Rail block, when the claim named one. */
  readonly group?: string
  readonly entries: readonly BuiltEntry[]
  /** Field blocks claimed with the section; empty means one flat column. */
  readonly groups: readonly SettingsGroup[]
}

/** One section registration plus the tie-breaker its `order` leaves open. */
interface Claim {
  readonly section: SettingsSection
  readonly sequence: number
}

/** Order comparison: explicit order first, registration order for ties. */
function byOrder(a: Claim, b: Claim): number {
  return (a.section.order ?? 0) - (b.section.order ?? 0) || a.sequence - b.sequence
}

/**
 * Create an empty registry.
 *
 * @returns the registry; one per panel instance, so two panels never share sections.
 */
export function createSectionRegistry(): SectionRegistry {
  const claims: Claim[] = []
  return {
    register(section) {
      if (claims.some((claim) => claim.section.id === section.id)) {
        throw new Error('settings section already registered: ' + section.id)
      }
      const claim: Claim = { section, sequence: claims.length }
      claims.push(claim)
      return () => {
        const at = claims.indexOf(claim)
        if (at >= 0) claims.splice(at, 1)
      }
    },
    list() {
      return [...claims].sort(byOrder).map((claim) => claim.section)
    },
  }
}

/** Whether a value is a plain data object the walkers may descend into. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Merge the profile override over the inherited layer.
 *
 * Objects merge, so a form sees every inherited key the profile did not touch;
 * arrays and scalars replace wholesale, because half of a list is not a list.
 *
 * @param inherited - what the package and its own patch layer contribute.
 * @param override - what the profile patch overrides.
 * @returns the value in effect.
 */
export function plainConfig(inherited: unknown, override: unknown): unknown {
  if (!isRecord(inherited) || !isRecord(override)) return override === undefined ? inherited : override
  const merged: Record<string, unknown> = { ...inherited }
  for (const [key, value] of Object.entries(override)) merged[key] = plainConfig(inherited[key], value)
  return merged
}

/**
 * Minimal structural view of a live Schemastery node.
 *
 * Only the relations the masker walks are named. Everything else on the instance
 * is ignored, which is what keeps this file free of a Schemastery import.
 */
interface SchemaNode {
  type?: string
  meta?: { role?: unknown }
  /** `object` properties, keyed by property name. */
  dict?: Record<string, SchemaNode>
  /** `dict` / `array` / `transform` element schema. */
  inner?: SchemaNode
  list?: SchemaNode[]
}

/** Replace every secret leaf with the mask, recording where each one was. */
function maskWalk(node: SchemaNode | undefined, value: unknown, path: string[], found: string[][]): unknown {
  if (node === undefined) return value
  if (node.meta?.role === 'secret') {
    // An absent or empty secret stays as it is: a form must be able to tell
    // "unset" from "set to something you are not allowed to see". Masking the
    // empty string puts eight dots in a field that holds nothing, and eight dots
    // read as "already configured" — the opposite of what an unset row says.
    if (value === undefined || value === '') return value
    found.push(path)
    return SECRET_MASK
  }
  switch (node.type) {
    case 'object': {
      if (!isRecord(value)) return value
      const rebuilt: Record<string, unknown> = { ...value }
      for (const [key, child] of Object.entries(node.dict ?? {})) {
        const masked = maskWalk(child, rebuilt[key], [...path, key], found)
        if (masked !== undefined || key in rebuilt) rebuilt[key] = masked
      }
      return rebuilt
    }
    case 'dict': {
      if (!isRecord(value)) return value
      const rebuilt: Record<string, unknown> = {}
      for (const [key, child] of Object.entries(value)) {
        rebuilt[key] = maskWalk(node.inner, child, [...path, key], found)
      }
      return rebuilt
    }
    case 'array': {
      if (!Array.isArray(value)) return value
      return value.map((entry, index) => maskWalk(node.inner, entry, [...path, String(index)], found))
    }
    case 'union':
    case 'intersect':
      return (node.list ?? []).reduce((current, child) => maskWalk(child, current, path, found), value)
    case 'transform':
      return maskWalk(node.inner, value, path, found)
    default:
      return value
  }
}

/**
 * Mask every `role('secret')` field of a value.
 *
 * @param schema - the row's live schema.
 * @param value - the value in effect.
 * @returns the masked value and the path of every secret it hid.
 */
export function maskSecrets(schema: unknown, value: unknown): { value: unknown; secrets: string[][] } {
  const secrets: string[][] = []
  const masked = maskWalk(schema as SchemaNode | undefined, value, [], secrets)
  return { value: masked, secrets }
}

/** The value at a path, walking arrays by index. */
function atPath(root: unknown, path: readonly string[]): unknown {
  let node: unknown = root
  for (const segment of path) {
    if (Array.isArray(node)) node = node[Number(segment)]
    else if (isRecord(node)) node = node[segment]
    else return undefined
  }
  return node
}

/** Delete the leaf at a path, if it is still there. */
function deleteAtPath(root: unknown, path: readonly string[]): void {
  const parent = atPath(root, path.slice(0, -1))
  const leaf = path[path.length - 1]
  if (leaf === undefined) return
  if (Array.isArray(parent)) parent.splice(Number(leaf), 1)
  else if (isRecord(parent)) delete parent[leaf]
}

/**
 * Drop the mask from a patch before it becomes config.
 *
 * A client that did not touch a secret sends the mask back, and writing that
 * over the real token would destroy a credential nobody meant to change.
 *
 * @param patch - the patch as received.
 * @param secrets - secret paths of the row being written.
 * @returns a detached copy with every untouched secret removed.
 */
export function stripMasked(
  patch: Record<string, unknown>,
  secrets: readonly (readonly string[])[],
): Record<string, unknown> {
  const clean = structuredClone(patch)
  for (const path of secrets) {
    if (atPath(clean, path) === SECRET_MASK) deleteAtPath(clean, path)
  }
  return clean
}

/**
 * Fingerprint a row's effective config.
 *
 * The config editor has no revision of its own, and a settings form still needs
 * optimistic concurrency: this is the smallest token that notices "someone else
 * wrote this row since you read it".
 *
 * Hashed over the value the editor itself calls `current`, not over the
 * profile's raw override — those are two different objects the moment a row
 * leans on its schema defaults.
 *
 * @param raw - {@link ConfigEditorService} `entry.options.config`.
 * @returns 12 hex characters.
 */
export function revisionOf(raw: unknown): string {
  return createHash('sha1')
    .update(JSON.stringify(raw === undefined ? {} : raw))
    .digest('hex')
    .slice(0, 12)
}

/**
 * The row's live schema, when it has one.
 *
 * @param entry - a config row.
 * @returns the Schemastery instance, or undefined for a row with no Config.
 */
function liveSchemaOf(entry: ConfigRowEntry): unknown {
  const schema = entry.fiber?.runtime?.Config
  return schema === undefined || schema === null ? undefined : schema
}

/**
 * The schema in the JSON form the wire carries.
 *
 * @param schema - a live Schemastery instance.
 * @returns `schema.toJSON()` when the instance has one, else the schema itself.
 */
function schemaJsonOf(schema: unknown): unknown {
  const toJSON = (schema as { toJSON?: unknown }).toJSON
  return typeof toJSON === 'function' ? (toJSON as () => unknown).call(schema) : schema
}

/**
 * Prepare one config row for the page.
 *
 * @param state - the row and its two layers, from `configuration()`.
 * @returns the row, or undefined when it declares no Config and so has no form.
 */
export function readRow(state: ConfigRowState): Row | undefined {
  const schema = liveSchemaOf(state.entry)
  if (schema === undefined) return undefined
  const masked = maskSecrets(schema, plainConfig(state.inherited, state.override))
  return {
    ns: state.entry.options.id,
    title: state.entry.options.name,
    schema: schemaJsonOf(schema),
    value: masked.value,
    raw: state.override,
    // Fingerprinted from the effective config, because that is what
    // `ConfigEditorService.edit` hands the updater as `current`. Hashing the raw
    // override instead only agrees with it on rows that already override every
    // default, so on a fresh row every save came back 409.
    revision: revisionOf(state.entry.options.config),
    secrets: masked.secrets,
  }
}

/**
 * Prepare every config row that has a form.
 *
 * @param editor - the host config editor.
 * @returns the rows, in the order the host lists them.
 */
export function readRows(editor: ConfigEditorService): Row[] {
  return editor.configuration().flatMap((state) => {
    const row = readRow(state)
    return row === undefined ? [] : [row]
  })
}

/** Reduce a row to the fields a form renders. */
function entryOf(row: Row): BuiltEntry {
  return { ns: row.ns, schema: row.schema, value: row.value, revision: row.revision }
}

/**
 * Attach rows to sections.
 *
 * @param rows - every row that has a form.
 * @param registry - the claimed sections.
 * @returns the sections in display order, each with the rows that exist today.
 */
export function buildSections(rows: readonly Row[], registry: SectionRegistry): BuiltSection[] {
  const byNs = new Map<string, Row>()
  for (const row of rows) byNs.set(row.ns, row)

  const claimed = new Set<string>()
  const built: BuiltSection[] = []
  for (const section of registry.list()) {
    const entries = section.entries.flatMap((ns) => {
      claimed.add(ns)
      const row = byNs.get(ns)
      return row === undefined ? [] : [entryOf(row)]
    })
    // A section whose rows are all gone is not rendered: an empty card is a card
    // a person learns to skip, and the row it grouped is gone for a reason.
    if (entries.length === 0) continue
    built.push({
      id: section.id,
      title: section.title,
      order: section.order ?? 0,
      ...(section.group === undefined ? {} : { group: section.group }),
      entries,
      groups: section.groups ?? [],
    })
  }

  // An unclaimed row is not shown. This page is 十一灵's own settings, not the
  // harness's plugin manager: a profile carries a hundred rows, and every one of
  // them getting a section turns five real settings into a haystack. A package
  // that wants to be here claims a section while it is loaded — that is what the
  // slot is for.
  return built
}

/** One provider with the models it published, in catalog order. */
export interface ModelProvider {
  readonly id: string
  readonly name: string
  readonly models: readonly {
    readonly id: string
    readonly name: string
    readonly efforts: readonly { readonly id: string; readonly name: string }[]
    readonly defaultEffort?: string
  }[]
}

/** A provider whose models could not be listed, kept instead of hidden. */
export interface ModelFailure {
  readonly provider: string
  readonly message: string
}

/** What GET /api/models answers. */
export interface ModelCatalog {
  readonly providers: readonly ModelProvider[]
  readonly failures: readonly ModelFailure[]
}

/**
 * Map one model to the picker's shape.
 *
 * @param model - a catalog entry.
 * @returns id, label, and the reasoning efforts it offers.
 */
function modelOf(model: LlmModelInfo): ModelProvider['models'][number] {
  return {
    id: model.id,
    name: model.name,
    efforts: (model.reasoning?.efforts ?? []).map((effort) => ({ id: effort.id, name: effort.name })),
    ...(model.reasoning?.defaultEffort === undefined
      ? {}
      : { defaultEffort: model.reasoning.defaultEffort }),
  }
}

/**
 * Read the whole model catalog.
 *
 * A provider that fails to enumerate is reported in `failures` rather than
 * blanking the picker: one misconfigured route must not hide the working ones.
 *
 * @param llm - the host model catalog service.
 * @returns every provider's models plus the routes that refused to answer.
 */
export async function describeModels(llm: LlmService): Promise<ModelCatalog> {
  const listed = await Promise.all(
    llm.listProviders().map(async (provider) => {
      try {
        return { provider, models: await llm.listModels(provider.id) }
      } catch (error) {
        return { provider, error }
      }
    }),
  )
  const providers: ModelProvider[] = []
  const failures: ModelFailure[] = []
  for (const row of listed) {
    if ('error' in row) {
      failures.push({
        provider: row.provider.id,
        message: errorMessage(row.error),
      })
      continue
    }
    providers.push({ id: row.provider.id, name: row.provider.name, models: row.models.map(modelOf) })
  }
  return { providers, failures }
}

/** One choice list, keyed by the schema `role` that asked for it. */
export interface ChoiceOption {
  readonly value: string
  readonly label: string
}

/**
 * Read the value domains the host owns.
 *
 * Two Config fields name an agent preset and one names a permission preset.
 * Both are strings as far as Schemastery is concerned, and both accept only what
 * is registered right now — so the roster is read, never written down, and a
 * deployment that registered one more preset gets one more option with no code
 * change here.
 *
 * Absent services yield absent keys rather than empty lists: a field whose
 * domain nobody can enumerate stays a text box, which is honest, instead of
 * becoming a select with nothing to select.
 *
 * @param presets - the host agent-preset roster, when this deployment has one.
 * @param permissions - the host permission-preset catalog, when it has one.
 * @returns the choice lists, addressed by schema role.
 */
export async function describeChoices(
  presets: AgentPresetService | undefined,
  permissions: PermissionPresetService | undefined,
): Promise<Record<string, readonly ChoiceOption[]>> {
  const choices: Record<string, readonly ChoiceOption[]> = {}
  if (presets !== undefined) {
    choices['preset'] = (await presets.list()).map((preset) => ({
      value: preset.id,
      // The first line carries the reason, not just the verdict: "加载失败" on
      // its own sent this repository hunting through a live profile for why a
      // preset would not mount. The rest of an aggregate is unreadable in a
      // dropdown, and the first line already names the row that broke.
      label: preset.broken === undefined
        ? preset.name ?? preset.id
        : (preset.name ?? preset.id) + '（加载失败：' + preset.broken.split('\n')[0] + '）',
    }))
  }
  if (permissions !== undefined) {
    choices['permission-preset'] = permissions.catalog().options.map((option) => ({
      value: option.value,
      label: option.name,
    }))
  }
  return choices
}
