/**
 * Start the isolated dev instance.
 *
 * Two things this exists to prevent:
 *
 * 1. **Typing keys on a command line.** Secrets live in
 *    \`<DSH_HOME>/.credentials.yaml\` under \`refs:\`, and this launcher turns each
 *    entry into an environment variable. A plugin keyed by \`apiKeyEnv\` finds it
 *    and nothing secret ever reaches a shell history or the repository.
 * 2. **Borrowing the operator's DSH_HOME.** The home defaults to \`<repo>/.dsh-dev\`,
 *    which is gitignored, so a dev run cannot fight the real installation over
 *    credentials, ports or session state.
 *
 *   node scripts/dev-run.mjs                     # background, logs to <home>/dev.out.log
 *   node scripts/dev-run.mjs --foreground        # in this terminal
 *   node scripts/dev-run.mjs --profile dev --detach
 *
 * @module scripts/dev-run
 */

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))

function flag(name, fallback) {
  const at = process.argv.indexOf('--' + name)
  if (at >= 0 && process.argv[at + 1] !== undefined && !process.argv[at + 1].startsWith('--')) {
    return process.argv[at + 1]
  }
  return fallback
}

const has = (name) => process.argv.includes('--' + name)

const home = resolve(flag('home', join(here, '..', '.dsh-dev')))
const profile = flag('profile', 'dev')
const bin = resolve(flag('bin', join(homedir(), '.dsh', 'source', 'current', 'apps', 'cli', 'lib', 'bin.js')))
const outLog = resolve(flag('log', join(home, 'dev.out.log')))
const errLog = resolve(flag('err-log', join(home, 'dev.err.log')))
const foreground = has('foreground')

if (!existsSync(home)) {
  console.error('FAIL: ' + home + ' does not exist.')
  process.exit(1)
}
if (!existsSync(bin)) {
  console.error('FAIL: dsh CLI not found at ' + bin + ' (pass --bin).')
  process.exit(1)
}

/** \`refs:\` holds one \`NAME: value\` pair per line; that is all this needs. */
function readRefs(file) {
  if (!existsSync(file)) return {}
  const text = readFileSync(file, 'utf8')
  const start = text.indexOf('\nrefs:')
  if (start < 0) return {}
  const refs = {}
  for (const line of text.slice(start + 1).split(/\r?\n/).slice(1)) {
    if (line.trim() === '') continue
    const match = line.match(/^\s{2}([A-Za-z0-9_]+):\s*(.+)$/)
    if (match === null) break // a new top-level key ends the section
    refs[match[1]] = match[2].trim().replace(/^['"]|['"]$/g, '')
  }
  return refs
}

const refs = readRefs(join(home, '.credentials.yaml'))
const env = { ...process.env, DSH_HOME: home, ...refs }
const argv = [bin, '--profile', profile, '--no-open']

console.log('home    ' + home)
console.log('profile ' + profile)
console.log('secrets ' + (Object.keys(refs).join(', ') || '(none)'))

if (foreground) {
  const child = spawn(process.execPath, argv, { stdio: 'inherit', env })
  child.on('exit', (code) => process.exit(code ?? 0))
} else {
  mkdirSync(dirname(outLog), { recursive: true })
  writeFileSync(outLog, '')
  writeFileSync(errLog, '')
  const out = openSync(outLog, 'a')
  const err = openSync(errLog, 'a')
  const child = spawn(process.execPath, argv, { detached: true, stdio: ['ignore', out, err], env })
  child.unref()
  console.log('pid     ' + String(child.pid))
  console.log('log     ' + outLog)
}
