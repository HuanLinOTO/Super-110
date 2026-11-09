/**
 * Start the isolated dev instance, in this terminal.
 *
 * Three things this exists to prevent:
 *
 * 1. **Typing keys on a command line.** Secrets live in
 *    <DSH_HOME>/.credentials.yaml under \`refs:\`, and this launcher turns each
 *    entry into an environment variable. A plugin keyed by \`apiKeyEnv\` finds it
 *    and nothing secret ever reaches a shell history or the repository.
 * 2. **Borrowing the operator's DSH_HOME.** The home defaults to <repo>/.dsh-dev,
 *    which is gitignored, so a dev run cannot fight the real installation over
 *    credentials, ports or session state.
 * 3. **Running yesterday's build.** It rebuilds first. dsh loads \`lib/\` and
 *    \`tsc -b\` is incremental, so a skipped rebuild looks exactly like "my change
 *    did nothing".
 *
 * It stays in the foreground on purpose: that is what \`pnpm dev\` means
 * everywhere else, and Ctrl-C is the stop button. To run it detached, hand the
 * job to the shell — \`Start-Process\` on Windows, \`nohup … &\` elsewhere — which
 * is also the only way to get a process that truly outlives this one.
 *
 *   pnpm dev
 *   node scripts/dev-run.mjs --profile dev --no-build
 *   Start-Process node -ArgumentList 'scripts/dev-run.mjs' -WindowStyle Hidden
 *
 * @module scripts/dev-run
 */

import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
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

if (!existsSync(home)) {
  console.error('FAIL: ' + home + ' does not exist.')
  console.error('      That is the profile directory this instance runs against. Create it first:')
  console.error('        pnpm run link:dev')
  process.exit(1)
}
if (!existsSync(bin)) {
  console.error('FAIL: dsh CLI not found at ' + bin + ' (pass --bin <.../apps/cli/lib/bin.js>).')
  process.exit(1)
}

/** The refs section holds one NAME: value pair per line; that is all this needs. */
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

if (!has('no-build')) {
  const build = spawnSync('pnpm', ['run', 'build'], { stdio: 'inherit', shell: true })
  if (build.status !== 0) {
    console.error('FAIL: build failed; not starting.')
    process.exit(1)
  }
}

/**
 * Make sure the profile can hot-swap this repository's build output.
 *
 * Two settings have to be right, and both fail silently when they are not:
 *
 * - `root` is a chokidar path, not a glob (chokidar 5 dropped glob support), so
 *   a `packages/<pkg>/lib` glob matches nothing, and the watcher never notices a build.
 * - `ignored` defaults to a list that also drops every path segment starting with a
 *   matches it against the path RELATIVE TO THE PROFILE DIRECTORY. A package
 *   linked in from this working tree comes out as `../../../packages/core/lib/…`,
 *   whose first segment `..` starts with a dot and is therefore treated as hidden:
 *   chokidar treats the module as hidden and the build reaches nobody.
 *
 * Written here rather than left to documentation because a fresh clone has no
 * hmr row at all, and the symptom is not an error — it is "my change did
 * nothing". An existing row is never rewritten: whoever tuned it owns it.
 *
 * @param profileDir - the profile directory this run uses.
 */
function ensureHmr(profileDir) {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const packagesDir = join(here, '..', 'packages').replace(/\\/g, '/')
  const want = [
    '# Native HMR over this repository build output (written by scripts/dev-run.mjs).',
    '- id: hmr',
    '  config:',
    `    root: ['${packagesDir}']`,
    // No '**/.*' here: see the function comment.
    "    ignored: ['**/node_modules', 'cache', 'data']",
    '',
  ].join('\n')
  const current = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
  if (/-\s*id:\s*hmr\b/u.test(current)) {
    if (!/ignored:/u.test(current)) {
      console.log('warn     the profile has an hmr row without `ignored`; hot reload may silently do nothing')
    }
    return
  }
  appendFileSync(patchPath, (current.endsWith('\n') || current === '' ? '' : '\n') + want)
  console.log('hmr      root + ignored written to ' + patchPath)
}
ensureHmr(join(home, 'profiles', profile))

const refs = readRefs(join(home, '.credentials.yaml'))
const env = { ...process.env, DSH_HOME: home, ...refs }

console.log('home     ' + home)
console.log('profile  ' + profile)
console.log('secrets  ' + (Object.keys(refs).join(', ') || '(none)'))
console.log('')

// `--expose-internals` is not optional: the HMR service refuses to construct
// without `loader.internal` ("--expose-internals is required for HMR service"),
// and a profile whose hmr row failed to load still lists it — the row exists,
// nothing watches, and every build silently reaches nobody. That failure looks
// exactly like "my change did nothing", so the flag lives here rather than in a
// shell alias somebody forgets.
const child = spawn(process.execPath, ['--expose-internals', bin, '--profile', profile, '--no-open'], { stdio: 'inherit', env })
child.on('exit', (code, signal) => process.exit(code ?? (signal === null ? 0 : 1)))

