import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const patch = readFileSync(new URL('../../core/cordis.patch.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

/** The rows of one preset in the core patch, as text. */
function preset(id: string): string {
  const start = patch.indexOf('- id: ' + id + '\n')
  expect(start, id + ' is not declared in packages/core/cordis.patch.yml').toBeGreaterThan(-1)
  const next = patch.indexOf('\n    - id: ', start + 1)
  return patch.slice(start, next === -1 ? undefined : next)
}

describe('worker prompt wiring', () => {
  it('is mounted inside the worker preset', () => {
    // The rules are part of the worker's assembly, so they exist only if this
    // row does. Losing it would drop the discipline silently — no other test
    // or startup path would notice.
    expect(preset('super110-worker')).toContain("name: '@super110/worker-prompt'")
  })

  it('is not mounted on the router, which answers people instead of working', () => {
    expect(preset('super110-router')).not.toContain('@super110/worker-prompt')
  })
})
