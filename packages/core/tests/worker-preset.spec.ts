import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n')

const indent = (line: string) => line.length - line.trimStart().length

/** One preset's plugin rows as `id name`, read off the patch text. */
function pluginsOf(presetId: string): string[] {
  const lines = patch.split('\n')
  const start = lines.findIndex(line => line.trim() === `- id: ${presetId}`)
  if (start < 0) throw new Error(`${presetId} is not declared in packages/core/cordis.patch.yml`)
  const at = lines.findIndex((line, index) => index > start && line.trim().startsWith('plugins:'))
  if (at < 0) throw new Error(`${presetId} declares no plugins`)
  if (lines[at]!.trim() === 'plugins: []') return []
  const base = indent(lines[at]!)
  const rows: string[] = []
  for (const line of lines.slice(at + 1)) {
    if (line.trim() !== '' && indent(line) <= base) break
    const row = /^\s*- id: (\S+)$/.exec(line)
    if (row !== null) { rows.push(row[1]!); continue }
    const name = /^\s*name: '([^']+)'$/.exec(line)
    if (name !== null) {
      const last = rows.length - 1
      if (last >= 0 && !rows[last]!.includes(' ')) rows[last] = `${rows[last]} ${name[1]}`
    }
  }
  return rows
}

/**
 * A NearBot ticket is a Worker activation inside the user's own Guest. An empty
 * preset once made every product ticket a Worker with no shell, no files and no
 * web — able to discuss the work but not to do it.
 */
describe('the NearBot Worker preset', () => {
  it('mounts the same working tools as the resident Worker', () => {
    expect(pluginsOf('super110-nearbot-worker')).toEqual(pluginsOf('super110-worker'))
  })

  it('keeps the tool rows themselves, not just a matching shape', () => {
    expect(pluginsOf('super110-nearbot-worker').map(row => row.split(' ')[0])).toEqual([
      'tool-bash', 'tool-pwsh', 'tool-fs-search', 'tool-web', 'tool-jobs', 'worker-prompt',
    ])
  })
})
