import { readFileSync, writeFileSync } from 'node:fs'

const [seedPath, targetPath, outPath] = process.argv.slice(2)
const seed = JSON.parse(readFileSync(seedPath, 'utf8'))
let target = {}
try {
  target = JSON.parse(readFileSync(targetPath, 'utf8'))
} catch {}

const dependencies = { ...(seed.dependencies ?? {}) }
for (const [name, version] of Object.entries(target.dependencies ?? {})) {
  // Keys absent from the seed are operator-installed plugins; seed-owned keys move
  // with the image so version-gated official packages upgrade together.
  if (!(name in dependencies)) dependencies[name] = version
}

const seedBundles = seed.dsh?.profile?.bundles ?? []
const targetBundles = target.dsh?.profile?.bundles ?? []
const bundles = [...seedBundles, ...targetBundles.filter((name) => !seedBundles.includes(name))]
const merged = {
  ...seed,
  dependencies,
  dsh: {
    ...seed.dsh,
    profile: { ...seed.dsh?.profile, bundles },
  },
}
writeFileSync(outPath, JSON.stringify(merged, null, 2) + '\n')
