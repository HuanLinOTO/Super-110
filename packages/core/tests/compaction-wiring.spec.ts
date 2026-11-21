import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const profile = readFileSync(new URL('../../../deploy/profile/cordis.patch.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

/** One top-level row of the deployment profile, as text. */
function row(id: string): string {
  const start = profile.indexOf('- id: ' + id + '\n')
  expect(start, id + ' is not declared in deploy/profile/cordis.patch.yml').toBeGreaterThan(-1)
  const next = profile.indexOf('\n- id: ', start + 1)
  return profile.slice(start, next === -1 ? undefined : next)
}

describe('compaction wiring', () => {
  // A preset cannot carry these rows: it mounts under the registry's scope with
  // `isolate`, and an isolated service is invisible to every context outside
  // that realm — @super110/core's watchdog read `compaction` as undefined while
  // a 594k-token session kept growing. On the host plane there is one copy, it
  // serves every agent, and the watchdog can reach it.
  for (const id of ['compaction-basic', 'command-compact', 'tool-result-pruner']) {
    it(`re-opens ${id} on the host plane`, () => {
      expect(row(id)).toContain('disabled: false')
    })
  }

  it('keeps the threshold on the own scale of the meter', () => {
    // The meter prices this deployment's Chinese at 4 characters per token: one
    // live session measured 92k by the heuristic and 594k by provider usage.
    // The default 0.8 threshold never fires; 0.1 lands the checkpoint.
    expect(row('compaction-basic')).toContain('thresholdRatio: 0.1')
    expect(row('compaction-basic')).toContain('retainRatio: 0.03')
  })
})
