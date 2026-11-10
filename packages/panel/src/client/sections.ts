/**
 * Which settings sections draw themselves.
 *
 * A module-level map rather than the shell's child-slot render face: a keyed
 * slot nobody registered into renders as an empty node, and the render face
 * offers no way to ask "did anyone come?" — so a page that branches on its
 * return value cannot tell a contributed section from an empty one, and draws
 * nothing at all. The map answers that question outright, and the only writer
 * is this package's own `apply`, so what the page reads is what was claimed.
 *
 * @module @super110/panel/client/sections
 */

import type { ComponentType } from 'react'
import type { ModelCatalog, SettingsSection, SourceHealth, SourceKind } from './api.ts'

/**
 * Header registered for sections nobody claimed one for.
 *
 * Adapters are the reason this exists: each ships its own settings section with
 * its own id, and a page that had to name them all would need an edit every time
 * a platform is added. One wildcard claims the strip for every section, and the
 * card itself decides whether that section is an adapter at all.
 */
export const ANY_SECTION = '*'

/** What a section component is handed. */
export interface SectionProps {
  readonly section: SettingsSection
  readonly catalog: ModelCatalog | undefined
  /** Reload the document after a write, so the form shows what landed. */
  readonly onReload: () => void
}

/** What a section's header area is handed. */
export interface SectionHeaderProps {
  readonly section: SettingsSection
  /** Every live source, each measuring itself. */
  readonly sources: readonly SourceHealth[]
  /** Every registered source kind, including the ones with nothing running. */
  readonly kinds: readonly SourceKind[]
  /** Ask the host to tear one adapter down and bring it back up. */
  readonly onReconnect: (kind: string, instance: string) => void
}

/** Claimed sections; absent means the generic form draws it. */
const CLAIMS = new Map<string, ComponentType<SectionProps>>()

/** Claimed header areas, by section id. */
const HEADERS = new Map<string, ComponentType<SectionHeaderProps>>()

/**
 * Claim one section.
 *
 * @param id - section id, as `GET /api/settings` names it.
 * @param component - the component that draws it.
 * @returns the withdraw function, idempotent.
 */
export function registerSection(id: string, component: ComponentType<SectionProps>): () => void {
  CLAIMS.set(id, component)
  let withdrawn = false
  return () => {
    if (withdrawn) return
    withdrawn = true
    // Only drop our own claim: a newer registration on the same id keeps it.
    if (CLAIMS.get(id) === component) CLAIMS.delete(id)
  }
}

/**
 * The component that draws one section.
 *
 * @param id - section id.
 * @returns the claimed component, or undefined for the generic form.
 */
export function sectionComponent(id: string): ComponentType<SectionProps> | undefined {
  return CLAIMS.get(id)
}

/**
 * Claim one section's header area — the strip above its first field.
 *
 * Separate from {@link registerSection} on purpose: a section's fields come from
 * its schema, while its header answers a different question ("is this thing
 * actually running"), and the two change for different reasons.
 *
 * @param id - section id, as `GET /api/settings` names it.
 * @param component - the component that draws the header.
 * @returns the withdraw function, idempotent.
 */
export function registerSectionHeader(
  id: string,
  component: ComponentType<SectionHeaderProps>,
): () => void {
  HEADERS.set(id, component)
  let withdrawn = false
  return () => {
    if (withdrawn) return
    withdrawn = true
    if (HEADERS.get(id) === component) HEADERS.delete(id)
  }
}

/**
 * The component that draws one section's header area.
 *
 * @param id - section id.
 * @returns the claimed header, or undefined when nobody claimed one.
 */
export function sectionHeaderComponent(id: string): ComponentType<SectionHeaderProps> | undefined {
  return HEADERS.get(id) ?? HEADERS.get(ANY_SECTION)
}
