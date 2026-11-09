import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { CONFIG_GROUPS, Config, claimSettingsSection } from '../src/index.ts'
import type { SettingsSectionClaim } from '../src/index.ts'

/**
 * A context reduced to what `claimSettingsSection` touches.
 *
 * `inject` is modelled the way cordis behaves — the callback runs while every
 * dependency is available — which is what lets a test bring the panel up late.
 */
function harness(options: { panel?: boolean } = {}) {
  const registered: SettingsSectionClaim[] = []
  const withdrawn: string[] = []
  const disposers: (() => unknown)[] = []
  const pending: ((scope: unknown) => void)[] = []
  const services: Record<string, unknown> = {}
  const registry = {
    register(section: SettingsSectionClaim): () => void {
      registered.push(section)
      return () => {
        withdrawn.push(section.id)
      }
    },
  }
  /** The context a dependency's lifetime owns. */
  const scopeOf = () => ({
    get: (name: string) => services[name],
    effect: (body: () => unknown) => {
      disposers.push(body())
    },
  })
  if (options.panel !== false) services['super110Settings'] = registry
  const ctx = {
    inject: (deps: string[], callback: (scope: unknown) => void) => {
      if (deps.every((dep) => services[dep] !== undefined)) callback(scopeOf())
      else pending.push(callback)
    },
  } as unknown as Context
  const claim = (section: SettingsSectionClaim): void => {
    claimSettingsSection(ctx, section)
  }
  return {
    claim,
    registered,
    withdrawn,
    disposers,
    /** Bring the panel up after the claiming package, the way a profile order might. */
    mountPanel: () => {
      services['super110Settings'] = registry
      for (const callback of pending.splice(0)) callback(scopeOf())
    },
  }
}

/** The section this package claims, as its `apply` claims it. */
const SECTION: SettingsSectionClaim = {
  id: 'core',
  title: '核心',
  order: 10,
  entries: ['super110-core'],
  groups: CONFIG_GROUPS,
}

describe('claimSettingsSection', () => {
  it('registers the section while a registry exists', () => {
    const h = harness()
    h.claim(SECTION)
    expect(h.registered).toEqual([SECTION])
  })

  it('registers it when the panel mounts later, instead of losing it silently', () => {
    // The reason this is `ctx.inject` and not a one-shot read: row order is a
    // property of the profile, and a package mounted first used to drop its
    // section without a word.
    const h = harness({ panel: false })
    h.claim(SECTION)
    expect(h.registered).toEqual([])
    h.mountPanel()
    expect(h.registered).toEqual([SECTION])
  })

  it('withdraws the section when the plugin unloads', () => {
    const h = harness()
    h.claim(SECTION)
    for (const dispose of h.disposers) dispose()
    expect(h.withdrawn).toEqual(['core'])
  })

  it('registers nothing in a headless deployment, and never throws', () => {
    const h = harness({ panel: false })
    expect(() => h.claim(SECTION)).not.toThrow()
    expect(h.registered).toEqual([])
  })
})

describe('CONFIG_GROUPS', () => {
  /** The row's own fields, straight off the live schema. */
  const present = Object.keys((Config as unknown as { dict: Record<string, unknown> }).dict)

  it('names exactly the fields the row has, in both directions', () => {
    // The list is written by hand next to the schema it describes, so the
    // failure that has to be ruled out is drift: a renamed field would fall
    // silently into the trailing block, and a stale name would draw nothing.
    const claimed = CONFIG_GROUPS.flatMap((group) => group.fields)
    expect(claimed.filter((field) => !present.includes(field))).toEqual([])
    expect(present.filter((field) => !claimed.includes(field))).toEqual([])
  })

  it('claims every field once, so no control is drawn twice', () => {
    const claimed = CONFIG_GROUPS.flatMap((group) => group.fields)
    expect(new Set(claimed).size).toBe(claimed.length)
  })
})
