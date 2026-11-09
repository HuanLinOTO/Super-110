import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { Config, apply } from '../src/index.ts'
import type { Config as ImageGenConfig } from '../src/index.ts'

/** One registration as the panel's registry would receive it. */
interface Section {
  readonly id: string
  readonly title: string
  readonly order: number
  readonly entries: readonly string[]
}

/**
 * A context with the seams `apply` touches, and — unless a test says otherwise —
 * a panel registry behind `ctx.get('super110Settings')`.
 */
function harness(options: { panel?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'image-gen-slot-'))
  const registered: Section[] = []
  const withdrawn: string[] = []
  const teardowns: (() => unknown)[] = []
  let toolRegistrations = 0
  const services: Record<string, unknown> = {}
  if (options.panel !== false) {
    services['super110Settings'] = {
      register(section: Section): () => void {
        registered.push(section)
        return () => {
          withdrawn.push(section.id)
        }
      },
    }
  }
  const ctx = {
    tools: {
      register: () => {
        toolRegistrations += 1
        return () => {}
      },
    },
    get: (name: string) => services[name],
    effect: (body: () => unknown) => {
      teardowns.push(body())
    },
  } as unknown as Context

  apply(ctx, Config({ endpoint: 'https://img.example.com', outputDir: dir }) as unknown as ImageGenConfig)
  return {
    registered,
    withdrawn,
    teardowns,
    toolRegistrations: () => toolRegistrations,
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
