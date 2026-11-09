import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { Config, apply } from '../src/index.ts'
import type { Config as PackageConfig } from '../src/index.ts'

/** One registration as the panel's registry would receive it. */
interface Section {
  readonly id: string
  readonly title: string
  readonly order: number
  readonly entries: readonly string[]
  readonly groups?: readonly { row: string; title: string; fields: readonly string[] }[]
}

/**
 * A context with the seams `apply` touches, and an optional panel registry
 * behind `super110Settings`.
 *
 * `inject` is modelled the way cordis behaves: the callback runs while every
 * dependency is available, which is why `mountPanel` can be called later.
 */
function harness(options: { panel?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'image-gen-slot-'))
  const registered: Section[] = []
  const withdrawn: string[] = []
  const teardowns: (() => unknown)[] = []
  const pending: ((scope: unknown) => void)[] = []
  let toolRegistrations = 0
  const services: Record<string, unknown> = {}
  const registry = {
    register(section: Section): () => void {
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
      teardowns.push(body())
    },
  })
  if (options.panel !== false) services['super110Settings'] = registry
  const ctx = {
    tools: {
      register: () => {
        toolRegistrations += 1
        return () => {}
      },
    },
    get: (name: string) => services[name],
    inject: (deps: string[], callback: (scope: unknown) => void) => {
      if (deps.every((dep) => services[dep] !== undefined)) callback(scopeOf())
      else pending.push(callback)
    },
    effect: (body: () => unknown) => {
      teardowns.push(body())
    },
  } as unknown as Context

  apply(ctx, Config({ endpoint: 'https://img.example.com', outputDir: dir }) as unknown as PackageConfig)
  return {
    registered,
    withdrawn,
    teardowns,
    toolRegistrations: () => toolRegistrations,
    /** Bring the panel up after this package, the way a profile order might. */
    mountPanel: () => {
      services['super110Settings'] = registry
      for (const callback of pending.splice(0)) callback(scopeOf())
    },
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  }
}

describe('settings section', () => {
  it('claims the section its bundle patch row belongs to', () => {
    const h = harness()
    expect(h.registered).toEqual([
      { id: 'image-gen', title: '图片生成', order: 30, entries: ['super110-image-gen'] },
    ])
    h.cleanup()
  })

  it('claims it when the panel mounts after this package, instead of losing it silently', () => {
    const h = harness({ panel: false })
    expect(h.registered).toEqual([])
    h.mountPanel()
    expect(h.registered.map((section) => section.id)).toEqual(['image-gen'])
    h.cleanup()
  })

  it('withdraws the section when the plugin unloads, so no row outlives its plugin', () => {
    const h = harness()
    for (const teardown of h.teardowns) teardown()
    expect(h.withdrawn).toEqual(['image-gen'])
    h.cleanup()
  })

  it('mounts without a panel and claims nothing, because a headless deployment has no settings page', () => {
    const h = harness({ panel: false })
    expect(h.registered).toEqual([])
    expect(h.toolRegistrations()).toBe(1)
    h.cleanup()
  })
})
