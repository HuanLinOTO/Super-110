import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import { describe, expect, it } from 'vitest'
import { ONEBOT_ACTIONS } from '../src/actions.ts'
import { SKILLS_DIR, onebotSkillProvider } from '../src/skills.ts'

/** The provider as the registry would use it: no cwd, no signal. */
const provider = onebotSkillProvider()
const lookup = {}

/** Every SKILL.md in the package, with its text. */
async function skillFiles(): Promise<{ name: string; text: string }[]> {
  const entries = await readdir(SKILLS_DIR, { withFileTypes: true })
  const files: { name: string; text: string }[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    files.push({ name: entry.name, text: await readFile(join(SKILLS_DIR, entry.name, 'SKILL.md'), 'utf8') })
  }
  return files
}

describe('onebot skills', () => {
  it('publishes one skill per directory, each with a routable one-liner', async () => {
    const candidates = await provider.list(lookup)
    expect(candidates.map((entry) => entry.name).sort()).toEqual([
      'onebot',
      'onebot-file',
      'onebot-group',
      'onebot-member',
      'onebot-message',
    ])
    for (const candidate of candidates) {
      // The description is the whole of what the model sees before choosing, so
      // a directory name repeated back is a skill nobody loads.
      expect(candidate.description.length).toBeGreaterThan(20)
      expect(candidate.invocation.modelInvocable).toBe(true)
      expect(candidate.resourceBase).toMatchObject({ kind: 'directory' })
    }
  })

  it('loads the body without the frontmatter', async () => {
    const candidates = await provider.list(lookup)
    const one = candidates.find((entry) => entry.name === 'onebot-message')
    expect(one).toBeDefined()
    const skill = await provider.get(one!, lookup)
    expect(skill?.content.startsWith('---')).toBe(false)
    expect(skill?.content).toMatch(/send_group_msg/)
    expect(skill?.name).toBe('onebot-message')
  })

  it('ignores a directory whose SKILL.md is missing or shapeless', async () => {
    const empty = await readdir(SKILLS_DIR)
    expect(empty.length).toBeGreaterThan(0)
    const alone = onebotSkillProvider({ dir: join(SKILLS_DIR, 'onebot-message') })
    // Pointed at a directory that holds SKILL.md directly, there is no skill
    // directory to find: the shape is <dir>/<name>/SKILL.md, not <dir>/SKILL.md.
    expect(await alone.list(lookup)).toEqual([])
  })

  it('documents every action the tool knows, and invents none', async () => {
    const guide = await readFile(join(SKILLS_DIR, 'onebot', 'SKILL.md'), 'utf8')
    // Only the action table: the response-field table above it is also a table.
    const listed = guide.slice(guide.indexOf('## 完整动作清单'))
    const rows = [...listed.matchAll(/^\| `([a-z0-9_]+)` \|/gm)].map((match) => match[1] ?? '')
    expect(rows.length).toBe(ONEBOT_ACTIONS.length)
    expect([...rows].sort()).toEqual([...ONEBOT_ACTIONS].sort())
  })

  it('never names an action that does not exist', async () => {
    const known = new Set(ONEBOT_ACTIONS)
    // An action is recognised by its verb prefix, because that is the one thing
    // a parameter never has: group_id and current_parent_directory are spelled
    // like ordinary identifiers, while set_group_ban starts with a verb only the
    // platform's own names start with. Two names escape the check —
    // group_poke and friend_poke — and the full-table test above covers them.
    const action = /`((?:_)?(?:get|set|send|delete|del|upload|mark|create|move|rename|trans|forward|fetch|ocr|can|clean|bot|nc|cancel|receive|refuse|download|check|translate|click|do)_[a-z0-9_]+)`/g
    for (const file of await skillFiles()) {
      for (const match of file.text.matchAll(action)) {
        const name = match[1] ?? ''
        // `super110_*` is this deployment's own tooling, not the platform's.
        if (name.startsWith('super110_')) continue
        expect(known.has(name), file.name + ' mentions an unknown action: ' + name).toBe(true)
      }
    }
  })

  it('registers with the real skill registry, not merely with a matching shape', async () => {
    const ctx = new Context()
    await ctx.plugin(SkillRegistry)
    ctx.skills.registerProvider(() => onebotSkillProvider())
    // The registry validates names, ranks and definitions on the way in, so a
    // provider that only looks right fails here rather than at runtime.
    const listed = (await ctx.skills.list()).map((entry) => entry.name).sort()
    expect(listed).toEqual(['onebot', 'onebot-file', 'onebot-group', 'onebot-member', 'onebot-message'])
    const loaded = await ctx.skills.get('onebot-group')
    expect(loaded?.content).toMatch(/set_group_ban/)
    expect(loaded?.resourceBase).toMatchObject({ kind: 'directory' })
  })

  it('says which skill covers what, so the model can pick a second one', async () => {
    const guide = await readFile(join(SKILLS_DIR, 'onebot', 'SKILL.md'), 'utf8')
    for (const name of ['onebot-message', 'onebot-group', 'onebot-member', 'onebot-file']) {
      expect(guide).toContain('skill ' + '`' + name + '`')
    }
  })
})