import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')

/** The rows of one preset in this bundle patch, as text. */
function preset(id: string): string {
  const start = patch.indexOf('- id: ' + id + '\n')
  expect(start, id + ' is not declared in packages/core/cordis.patch.yml').toBeGreaterThan(-1)
  const next = patch.indexOf('\n    - id: ', start + 1)
  return patch.slice(start, next === -1 ? undefined : next)
}

describe('agent compaction wiring', () => {
  for (const id of ['super110-worker', 'super110-router']) {
    it(`mounts a compaction backend on ${id}`, () => {
      // dsh-web-app disables the host-plane `compaction-basic`,
      // `command-compact` and `tool-result-pruner` rows, so a preset is the
      // only place that can give its agent a checkpoint. Without these rows the
      // session grows until the provider refuses it and the turn fails with
      // CONTEXT_WINDOW_EXCEEDED instead of compacting.
      const row = preset(id)
      expect(row).toContain("name: '@deepseek-ai/dsh-compaction-basic'")
      expect(row).toContain("name: '@deepseek-ai/dsh-compaction-tool-result-pruner'")
    })

    it(`retains a tail small enough to leave a range on ${id}`, () => {
      // The threshold is compared against real provider usage while the tail is
      // priced by the meter's heuristic, where an image reference costs ~50
      // tokens and the request pays tens of thousands. At the default 16% the
      // tail can cover the entire priced surface: nothing is left to shadow and
      // `compactPressure` returns null without logging, so the session grows
      // until the provider refuses it.
      expect(preset(id)).toContain('retainRatio: 0.03')
    })

    it(`leaves the token meter on the host plane for ${id}`, () => {
      // The meter owns the process-wide context-meter projection the browser
      // reads for every session, so a preset must not mount a second copy.
      expect(preset(id)).not.toContain('dsh-token-meter')
    })
  }
})
