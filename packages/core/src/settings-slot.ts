/**
 * The one seam a package uses to put its own config row on the settings page.
 *
 * The page belongs to `@super110/panel`, the fields belong to whoever declares
 * them. A package could read the registry once during `apply` and register on
 * the spot — that works only while the panel happens to load first, which is a
 * property of the profile's row order, not of this code. Declaring the
 * dependency instead lets cordis call back when, and only while, there is a
 * registry to register into, and drop the section again when either side goes.
 *
 * @module @super110/core/settings-slot
 */

import type { Context } from '@deepseek-ai/cordis'

/** One titled block of a config row's fields. */
export interface SettingsGroupClaim {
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

/** One section: a rail entry, and the config rows it shows. */
export interface SettingsSectionClaim {
  /** Stable section id, also the page's key for which rail item is open. */
  readonly id: string
  readonly title: string
  /** Ascending in the rail; ties keep registration order. */
  readonly order: number
  /** Profile patch row ids, e.g. `super110-core`. */
  readonly entries: readonly string[]
  /**
   * Which block of the rail this entry belongs to, e.g. `适配器`.
   *
   * Absent means the deployment's own settings, which are listed first and
   * without a heading. Adapters are a different kind of thing — they can be
   * unplugged, reconfigured and run more than once — so they get their own
   * block instead of being one more row between "核心" and "面板".
   */
  readonly group?: string
  /** Field blocks inside a row. Absent draws one flat column. */
  readonly groups?: readonly SettingsGroupClaim[]
}

/** The panel's registry, as much of it as a package needs. */
interface SettingsRegistry {
  register(section: SettingsSectionClaim): () => void
}

/** The service name the panel publishes while it is mounted. */
const SLOT = 'super110Settings'

/**
 * Claim a section on the settings page.
 *
 * Registering nothing is a normal outcome: a headless deployment has no panel,
 * and a package must mount anyway.
 *
 * @param ctx - the plugin context.
 * @param section - the rail entry and the rows it shows.
 */
export function claimSettingsSection(ctx: Context, section: SettingsSectionClaim): void {
  // Dynamic rather than declared in `inject`: this is a view, and a package
  // must not fail to activate because nothing can draw one.
  ctx.inject([SLOT], (scope: Context) => {
    const getter = (scope as unknown as { get?: (name: string) => unknown }).get
    const registry = typeof getter === 'function'
      ? getter.call(scope, SLOT) as SettingsRegistry | undefined
      : undefined
    if (registry === undefined) return
    const off = registry.register(section)
    // Withdrawn with either side, so the page never lists a row that is gone.
    scope.effect(() => off)
  })
}
