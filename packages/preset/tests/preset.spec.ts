import { describe, expect, it } from 'vitest'
import { Service } from '@deepseek-ai/cordis'
import type { Context } from '@deepseek-ai/cordis'
import { EntryGroup } from '@deepseek-ai/cordis-plugin-loader'
import Super110Preset from '../src/index.ts'

/** A registry that records what it was handed and what was withdrawn. */
function harness() {
  const registered: { id: string }[] = []
  const withdrawn: string[] = []
  const ctx = {
    agentPresets: {
      register: async (definition: { id: string }) => {
        registered.push(definition)
        return async () => {
          withdrawn.push(definition.id)
        }
      },
    },
  }
  return { ctx: ctx as unknown as Context, registered, withdrawn }
}

describe('Super110Preset', () => {
  it('marks itself as an entry group, so the child plugins evaluate their own !!js expressions', () => {
    const marker = (Super110Preset as unknown as Record<symbol, unknown>)[EntryGroup.key]
    expect(marker).toBe(true)
  })

  it('registers the declared preset under its own id', async () => {
    const h = harness()
    const definition = { id: 'super110-worker', plugins: [] } as never
    const init = new Super110Preset(h.ctx, definition)[Service.init]()
    const disposer = (await init.next()).value as () => Promise<void>
    expect(h.registered.map((entry) => entry.id)).toEqual(['super110-worker'])
    await disposer()
  })

  it('withdraws the preset when the row that declared it is disposed', async () => {
    const h = harness()
    const definition = { id: 'super110-router', plugins: [] } as never
    const init = new Super110Preset(h.ctx, definition)[Service.init]()
    const disposer = (await init.next()).value as () => Promise<void>
    await disposer()
    expect(h.withdrawn).toEqual(['super110-router'])
  })
})
