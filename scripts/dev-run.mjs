/**
 * Start the isolated dev instance, in this terminal.
 *
 * Three things this exists to prevent:
 *
 * 1. **Typing keys on a command line.** Secrets live in
 *    <DSH_HOME>/.credentials.yaml under `refs:`, and this launcher turns each
 *    entry into an environment variable. A plugin keyed by `apiKeyEnv` finds it
 *    and nothing secret ever reaches a shell history or the repository.
 * 2. **Borrowing the operator's DSH_HOME.** The home defaults to <repo>/.dsh-dev,
 *    which is gitignored, so a dev run cannot fight the real installation over
 *    credentials, ports or session state.
 * 3. **Running yesterday's build.** It rebuilds first. dsh loads `lib/` and
 *    `tsc -b` is incremental, so a skipped rebuild looks exactly like "my change
 *    did nothing".
 * 4. **Starting beside a run that never exited.** A second instance on the same
 *    profile does not fail fast: its webserver retries `EADDRINUSE` for about
 *    ninety seconds before giving up with "2 required plugins did not
 *    activate", and its resident session — the bot's only conversation —
 *    loses the write lease to the first one. Neither message names the cause,
 *    so both arrive as "startup is very slow" and "the bot went mute".
 *
 * It stays in the foreground on purpose: that is what `pnpm dev` means
 * everywhere else, and Ctrl-C is the stop button. To run it detached, hand the
 * job to the shell — `Start-Process` on Windows, `nohup … &` elsewhere — which
 * is also the only way to get a process that truly outlives this one.
 *
 *   pnpm dev
 *   node scripts/dev-run.mjs --profile dev --no-build
 *   Start-Process node -ArgumentList 'scripts/dev-run.mjs' -WindowStyle Hidden
 *
 * @module scripts/dev-run
 */

import { spawn, spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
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

/**
 * The port this profile serves on, read from its own webserver row.
 *
 * Read from the profile rather than written here: the port is what lets two
 * profiles run side by side, and a second copy in this file would drift from
 * the one the operator edits.
 *
 * @param dir - the profile directory.
 * @returns the configured port, or undefined when the row names none.
 */
function readPort(dir) {
  const patch = join(dir, 'cordis.patch.yml')
  if (!existsSync(patch)) return undefined
  const text = readFileSync(patch, 'utf8')
  const at = text.search(/^- id: webserver\b/mu)
  if (at < 0) return undefined
  const tail = text.slice(at + 1)
  const next = tail.search(/^- /mu)
  const row = next < 0 ? tail : tail.slice(0, next)
  const port = row.match(/^\s*port:\s*(\d+)/mu)
  return port === null ? undefined : Number(port[1])
}

/**
 * Whether something is already listening on a port.
 *
 * A bind attempt rather than a connect: a live listener that refuses
 * connections still owns the port, which is exactly the state that makes dsh
 * retry for a minute and a half.
 *
 * @param port - the port to try to claim.
 * @returns whether another process holds it.
 */
function portTaken(port) {
  return new Promise((settle) => {
    const probe = createServer()
    probe.once('error', (error) => settle(error.code === 'EADDRINUSE'))
    probe.once('listening', () => probe.close(() => settle(false)))
    probe.listen(port, '127.0.0.1')
  })
}

/**
 * Print who holds a port, straight to the terminal.
 *
 * Windows only, and best-effort: this repository is developed there, and one
 * readable line beats a portable "something is listening". The child inherits
 * stdio on purpose — reading its output through a pipe is what a confined shell
 * refuses to allow.
 *
 * @param port - the port to look up.
 */
function reportOccupant(port) {
  if (process.platform !== 'win32') return
  const script =
    'Get-NetTCPConnection -LocalPort ' + port + ' -State Listen -ErrorAction SilentlyContinue |' +
    ' Select-Object -First 1 -ExpandProperty OwningProcess |' +
    ' ForEach-Object { $p = Get-CimInstance Win32_Process -Filter ("ProcessId=" + $_);' +
    ' Write-Output ("      pid " + $p.ProcessId + "  " + $p.CommandLine) }'
  spawnSync('powershell', ['-NoProfile', '-Command', script], { stdio: 'inherit' })
}

const profileDir = join(home, 'profiles', profile)
const port = readPort(profileDir)
if (port !== undefined && (await portTaken(port))) {
  console.error('FAIL: port ' + port + ' is already serving this profile.')
  reportOccupant(port)
  console.error('      A dev instance from an earlier run is still alive. Stop it, then start again:')
  console.error('      a second one retries EADDRINUSE for ninety seconds and then fails, and the')
  console.error('      resident session it fights over leaves the bot unable to answer.')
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
 * nothing". This row is generated, so it is rewritten on every run: a row frozen
 * at a first boot stops watching the package added the next day.
 *
 * @param profileDir - the profile directory this run uses.
 */
function ensureHmr(profileDir) {
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const repoPackages = join(here, '..', 'packages')
  const packagesDir = repoPackages.replace(/\\/g, '/')
  // Only the compiled directories, never the whole tree. chokidar puts a kernel
  // watch on everything it is handed, and `packages/` is twenty packages of
  // `src/`, `tests/` and `node_modules`: watching the parent added nine seconds
  // to startup on this checkout, watching the build output adds under two.
  const roots = readdirSync(repoPackages, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(repoPackages, entry.name, 'lib')))
    .map((entry) => `      - '${packagesDir}/${entry.name}/lib'`)
  if (roots.length === 0) return
  const want = [
    '# Native HMR over this repository build output (written by scripts/dev-run.mjs).',
    '- id: hmr',
    '  config:',
    '    root:',
    ...roots,
    // No '**/.*' here: see the function comment.
    "    ignored: ['**/node_modules', 'cache', 'data']",
  ].join('\n') + '\n'
  const current = existsSync(patchPath) ? readFileSync(patchPath, 'utf8') : ''
  // The leading comment is part of the generated block, so the match has to
  // start above the row: matching only `- id: hmr` left one stale comment
  // behind per run, and the file grew a header it could never shed.
  const row = /^(?:# Native HMR over this repository build output[^\n]*\n)*- id: hmr\n(?:[ \t].*\n)*/mu.exec(current)
  if (row === null) {
    appendFileSync(patchPath, (current.endsWith('\n') || current === '' ? '' : '\n') + want)
    console.log('hmr      watching ' + roots.length + ' build directories')
    return
  }
  // Rewritten on every run, unlike the other rows: this one is generated from
  // the packages that exist right now, and a row frozen at a checkout's first
  // boot stops watching the package added the next day.
  if (row[0].trimEnd() === want.trimEnd()) return
  writeFileSync(patchPath, current.slice(0, row.index) + want + current.slice(row.index + row[0].length), 'utf8')
  console.log('hmr      watching ' + roots.length + ' build directories')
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

