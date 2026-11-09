#!/usr/bin/env node
/**
 * Link every Super-110 package into one dsh profile, in dependency order.
 *
 * The bundle package declares the other packages through `workspace:^`, so the
 * profile only has to know about it — but during development each package also
 * carries its own `cordis.patch.yml`, which lets a single package be added on
 * its own (that is how a tool gets tested without the IM stack behind it).
 *
 * Usage:
 *   node scripts/dev-link.mjs                 # defaults to the `dev` profile, the one `pnpm dev` runs
 *   node scripts/dev-link.mjs --profile web   # explicit profile
 *   node scripts/dev-link.mjs --dry-run       # print the commands only
 *
 * Nothing here is destructive: `dsh plugin add link:` is idempotent per package
 * and a wrong link is undone with `dsh plugin <profile> remove <name>`.
 */

import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const dryRun = args.includes('--dry-run')
const profileIndex = args.indexOf('--profile')
// Must be the profile `pnpm dev` starts, or the links land in a profile nothing
// ever boots: the launcher then fails with "DSH_HOME does not exist" while the
// link script reported success.
const profile = profileIndex >= 0 ? args[profileIndex + 1] : 'dev'

if (profileIndex >= 0 && !profile) {
  console.error('--profile needs a name')
  process.exit(1)
}

const packagesDir = join(repoRoot, 'packages')
if (!existsSync(packagesDir)) {
  console.error('no packages/ directory — run from the repository root')
  process.exit(1)
}

/**
 * Every package in the repository, in dependency-first order.
 *
 * Not just the bundles: a package without `dsh.bundle.patch` can still be named
 * by another package's composition — `@super110/preset` is mounted from core's
 * patch, never as a profile layer — and the loader resolves that name from the
 * profile's own `node_modules`. Skipping those packages produces a profile that
 * fails to boot with an unresolved module, days after the link script said it
 * succeeded.
 */
function packages() {
  const found = []
  for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const dir = join(packagesDir, entry.name)
    const manifest = join(dir, 'package.json')
    if (!existsSync(manifest)) continue
    const json = JSON.parse(readFileSync(manifest, 'utf8'))
    found.push({ dir, name: json.name, leaf: entry.name })
  }
  // `bundle` aggregates the rest, so it goes last: linking it first would make
  // dsh resolve sibling packages before the workspace links exist.
  return found.sort((a, b) => (a.leaf === 'bundle' ? 1 : 0) - (b.leaf === 'bundle' ? 1 : 0))
}

const targets = packages()
if (targets.length === 0) {
  console.error('no package.json under packages/')
  process.exit(1)
}

console.log(`repository: ${repoRoot}`)
console.log(`profile:    ${profile}`)
console.log(`packages:   ${targets.length}\n`)

for (const target of targets) {
  const argv = ['plugin', '--profile', profile, 'add', `link:${target.dir}`]
  console.log(`> dsh ${argv.join(' ')}`)
  if (dryRun) continue
  try {
    // stdio 'inherit' — a confined sandbox cannot open the pipes 'pipe' needs.
    execFileSync('dsh', argv, { stdio: 'inherit' })
  } catch (error) {
    console.error(`\nfailed on ${target.name}: ${error?.message ?? error}`)
    process.exit(1)
  }
}

console.log('\ndone. start it with:')
console.log(`  dsh --profile ${profile}`)
