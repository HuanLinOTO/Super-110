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
 * ### Why there is also a watcher
 *
 * dsh ships HMR, but it does not pick up changes here: its `hmr` row is
 * conditionally enabled, and its profile watcher never fired once for
 * `cordis.patch.yml` or for a linked package's build output, even with
 * `disabled: false` and a `root` pointing at `packages/` (docs/STATUS.md #39).
 * So the loop is explicit instead: watch `packages/`, rebuild, restart the
 * child. That is also the only thing that makes a `src` edit mean anything —
 * dsh loads `lib/`, so until `tsc -b` runs, nothing on disk has changed.
 *
 *   pnpm dev                        # watch, rebuild, restart
 *   node scripts/dev-run.mjs --no-watch
 *   node scripts/dev-run.mjs --profile dev --no-build
 *   Start-Process node -ArgumentList 'scripts/dev-run.mjs' -WindowStyle Hidden
 *
 * @module scripts/dev-run
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, watch } from 'node:fs'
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

const refs = readRefs(join(home, '.credentials.yaml'))
const env = { ...process.env, DSH_HOME: home, ...refs }

console.log('home     ' + home)
console.log('profile  ' + profile)
console.log('secrets  ' + (Object.keys(refs).join(', ') || '(none)'))
console.log('')

/** The one live child. Undefined means "a restart owns the slot". */
let child

/**
 * Start the profile.
 *
 * The exit handler compares against `child` rather than trusting a flag: a
 * process this launcher killed on purpose is superseded, and its exit code is
 * not the launcher's verdict.
 */
function start() {
  const proc = spawn(process.execPath, [bin, '--profile', profile, '--no-open'], { stdio: 'inherit', env })
  child = proc
  proc.on('exit', (code, signal) => {
    if (child !== proc) return
    process.exit(code ?? (signal === null ? 0 : 1))
  })
}

/** Stop the current child and wait for it to be gone. */
async function stop() {
  const proc = child
  child = undefined
  if (proc === undefined || proc.exitCode !== null) return
  await new Promise((resolve) => {
    proc.once('exit', resolve)
    proc.kill()
  })
}

/** Build, and report whether the tree is now loadable. */
function rebuild() {
  const build = spawnSync('pnpm', ['run', 'build'], { stdio: 'inherit', shell: true })
  return build.status === 0
}

let restarting = false
let queued = false

/**
 * Rebuild and restart, or queue one if a restart is already running.
 *
 * Edits arrive in bursts (an editor writes several files, a formatter rewrites
 * them again). Queuing rather than dropping keeps the last edit meaningful:
 * whatever the tree looks like when the current cycle ends gets built.
 */
async function restart() {
  if (restarting) {
    queued = true
    return
  }
  restarting = true
  try {
    console.log('')
    console.log('[dev] change detected, rebuilding')
    if (!rebuild()) {
      // A broken build is not a reason to lose the running instance: it is
      // still whatever the last good tree produced.
      console.log('[dev] build failed; the running instance keeps the last good build')
      return
    }
    console.log('[dev] restarting')
    await stop()
    start()
  } finally {
    restarting = false
    if (queued) {
      queued = false
      void restart()
    }
  }
}

start()

/**
 * Watch only what a person edits.
 *
 * Watching `packages/` recursively looked obvious and was wrong: `tsc -b` and
 * tsdown write into `lib/` and drop `*.tsbuildinfo` beside each `tsconfig`,
 * so every build fed the watcher that had just started it and the instance
 * restarted in a loop. Source and the two manifests are the whole input.
 */
const watching = !has('no-watch')
if (watching) {
  const root = resolve(join(here, '..', 'packages'))
  let pending
  const trigger = () => {
    clearTimeout(pending)
    pending = setTimeout(() => void restart(), 400)
  }
  const watchers = []
  let seen = 0
  try {
    for (const name of readdirSync(root)) {
      const dir = join(root, name)
      if (!existsSync(join(dir, 'src'))) continue
      seen += 1
      watchers.push(watch(join(dir, 'src'), { recursive: true }, trigger))
      // The package root is watched without recursion, so only the two files a
      // build never rewrites can start a restart.
      watchers.push(
        watch(dir, (_event, file) => {
          if (file === 'cordis.patch.yml' || file === 'package.json') trigger()
        }),
      )
    }
  } catch (error) {
    console.error('[dev] cannot watch ' + root + ': ' + error.message)
  }
  for (const watcher of watchers) {
    watcher.on('error', (error) => console.error('[dev] watcher: ' + error.message))
  }
  console.log('watching ' + seen + ' package sources under ' + root)
  process.on('exit', () => {
    for (const watcher of watchers) watcher.close()
  })
}
