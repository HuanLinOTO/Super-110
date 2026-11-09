/**
 * The names both halves of this package have to agree on.
 *
 * Collected so a typo is a compile error in one place instead of a silently
 * empty page: a wrong slot name registers into nothing and a wrong `ns` writes
 * to a row that does not exist.
 *
 * @module @super110/panel/client/names
 */

/** Profile patch row id of the core plugin, which owns the allow lists and worker effort. */
export const CORE_NS = 'super110-core'

/**
 * Profile patch row id of the harness's own default-model row.
 *
 * Super-110 has no model field of its own: this row is what DSH uses when an
 * agent has no explicit choice, so editing it here and there are the same edit.
 */
export const MODEL_NS = 'agent-default-model'

/** Section id the model row is filed under, as the panel's server half declares it. */
export const MODEL_SECTION_ID = 'model'

/**
 * What a config row is called on the page.
 *
 * A row id is an address, not a name: `agent-default-model` and `super110-core`
 * are how the profile points at a plugin, and printing one as a card title is
 * the kind of label that only makes sense to whoever wrote the patch file. A row
 * that is not listed here falls back to its id, which is still better than
 * hiding a card nobody can name.
 */
export const ROW_LABELS: Readonly<Record<string, string>> = Object.freeze({
  [CORE_NS]: '核心',
  'super110-onebot': 'OneBot',
  'super110-panel': '面板',
  // The row is the harness's default, not "the model" — the section is already
  // called that, and a card titled 模型 above a field named 模型 says nothing.
  [MODEL_NS]: '默认模型',
})

/** The label for one config row. */
export function rowLabel(ns: string): string {
  return ROW_LABELS[ns] ?? ns
}
