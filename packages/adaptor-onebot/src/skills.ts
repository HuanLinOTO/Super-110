/**
 * The NapCat reference that travels with this adapter, as skills.
 *
 * @remarks
 * One skill per directory, because that is the only shape a model can load
 * selectively: the catalog carries a name and one line per skill, and the body
 * is paid for only when it is asked for. A single skill with `references/`
 * would need `read` to reach its parts — and the router deliberately has no
 * `read`, so the parts would be unreachable exactly where they are needed.
 *
 * Registered as a provider rather than as five runtime skills so the files stay
 * the source of truth: editing a SKILL.md is the whole workflow, with no build
 * step and no copy of the text in TypeScript.
 *
 * @module @super110/adaptor-onebot/skills
 */

import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { BUNDLED_SKILL_RANK, isSkillName } from '@deepseek-ai/dsh-skill'
import type { SkillCandidate, SkillDefinition, SkillLookupOptions, SkillProvider } from '@deepseek-ai/dsh-skill'

/** Where the skill bodies live: `skills/<name>/SKILL.md` beside `src`/`lib`. */
export const SKILLS_DIR = fileURLToPath(new URL('../skills/', import.meta.url))

/** The name this provider registers under. */
export const SKILL_PROVIDER = 'super110-onebot'

/** What one skill directory holds: its frontmatter and its body. */
interface SkillFile {
  readonly name: string
  readonly description: string
  readonly whenToUse?: string
  readonly body: string
}

/**
 * Read one `SKILL.md`, or nothing when it is not one.
 *
 * Frontmatter is read as `key: value` pairs rather than parsed as YAML: the two
 * keys that matter are one-liners, and a YAML dependency for two keys would be
 * a bigger surface than the thing it parses.
 *
 * @param path - absolute path of the candidate file.
 * @returns the parsed skill, or undefined when the file is missing or shapes wrong.
 */
async function readSkill(path: string): Promise<SkillFile | undefined> {
  let text: string
  try {
    text = await readFile(path, 'utf8')
  } catch {
    // A half-removed directory is not worth failing a catalog read over.
    return undefined
  }
  const lines = text.split('\n')
  if ((lines[0] ?? '').trim() !== '---') return undefined
  const closing = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (closing < 0) return undefined
  const fields = new Map<string, string>()
  for (const line of lines.slice(1, closing)) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    fields.set(line.slice(0, at).trim(), line.slice(at + 1).trim())
  }
  const name = fields.get('name') ?? ''
  const description = fields.get('description') ?? ''
  if (!isSkillName(name) || description === '') return undefined
  const whenToUse = fields.get('whenToUse')
  return {
    name,
    description,
    ...(whenToUse === undefined || whenToUse === '' ? {} : { whenToUse }),
    body: lines.slice(closing + 1).join('\n').trim(),
  }
}

/**
 * The skill provider this adapter publishes.
 *
 * Reads the directory on every catalog observation. The registry caches the
 * result until something invalidates it, so this is not a per-turn cost, and
 * the alternative — a cache here — would mean a stale body after an edit with
 * no second source of truth to check it against.
 *
 * @param options - the directory to scan; defaults to the packaged one.
 */
export function onebotSkillProvider(options: { readonly dir?: string } = {}): SkillProvider {
  const dir = options.dir ?? SKILLS_DIR
  return {
    name: SKILL_PROVIDER,
    async list(_lookup: SkillLookupOptions): Promise<readonly SkillCandidate[]> {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return []
      }
      const candidates: SkillCandidate[] = []
      for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
        if (!entry.isDirectory()) continue
        const path = join(dir, entry.name, 'SKILL.md')
        const skill = await readSkill(path)
        if (skill === undefined) continue
        candidates.push({
          name: skill.name,
          description: skill.description,
          ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
          invocation: { modelInvocable: true, userInvocable: true },
          source: 'bundled',
          provider: SKILL_PROVIDER,
          // Packaged with the adapter rather than read from a workspace, which
          // is what BUNDLED_SKILL_RANK is for; a project-level skill of the same
          // name still wins, which is the direction that should win.
          rank: BUNDLED_SKILL_RANK,
          locator: { path, directory: join(dir, entry.name) },
          resourceBase: { kind: 'directory', path: join(dir, entry.name) },
          path,
        })
      }
      return candidates
    },
    async get(candidate: SkillCandidate, _lookup: SkillLookupOptions): Promise<SkillDefinition | undefined> {
      const locator = candidate.locator as { path?: unknown; directory?: unknown } | undefined
      const path = typeof locator?.path === 'string' ? locator.path : undefined
      if (path === undefined) return undefined
      const skill = await readSkill(path)
      if (skill === undefined) return undefined
      const directory = typeof locator?.directory === 'string' ? locator.directory : undefined
      return {
        name: skill.name,
        description: skill.description,
        ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
        invocation: candidate.invocation,
        source: candidate.source,
        provider: SKILL_PROVIDER,
        ...(directory === undefined ? {} : { resourceBase: { kind: 'directory' as const, path: directory } }),
        path,
        content: skill.body,
      }
    },
  }
}
