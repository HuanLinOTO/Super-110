/**
 * Slash commands and skills typed into a chat, with DSH's own semantics.
 *
 * DSH's composer reads `/name` two ways: a registered command runs against the
 * agent without reaching the model, and a user-invocable skill is loaded into
 * the conversation beside the user's own words. A chat platform has no
 * composer, so the line arrives as ordinary text; this module resolves it
 * through the same registries (`ctx.commands`, `ctx.skills`) the composer
 * uses, never through a copy of their rules.
 *
 * @module @super110/core/inbound/slash
 */

import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { CommandResult, CommandRuntime } from '@deepseek-ai/dsh-commands'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { isSkillName, isUserInvocable, renderSkillContent, type SkillRegistry, type SkillSummary } from '@deepseek-ai/dsh-skill'

/** One command or skill as a catalog lists it. */
export interface SlashEntry {
  readonly name: string
  readonly description: string
}

/** What a person can invoke with `/name` in one Bot's conversations. */
export interface SlashCatalog {
  readonly commands: readonly SlashEntry[]
  readonly skills: readonly SlashEntry[]
}

/** How one slash line resolved. */
export type SlashAction =
  | {
    readonly kind: 'command'
    readonly name: string
    /** Run the command against the agent; settles with DSH's own result. */
    readonly run: (signal: AbortSignal) => Promise<CommandResult>
  }
  | {
    readonly kind: 'skill'
    readonly name: string
    /** The skill body, injected after the person's message exactly as DSH injects it. */
    readonly message: UserMessage
  }

const GESTURE = /^\/([a-z0-9][a-z0-9_-]*)(?=\s|$)/

interface WorkingDirectory {
  ensure(agent: Agent, signal?: AbortSignal): Promise<string>
}

/** Resolves and catalogs slash invocations for the agents of one context. */
export class SlashCommands {
  constructor(private readonly ctx: Context) {}

  /**
   * Every command and user-invocable skill one agent offers.
   *
   * @param agent - the agent whose scoped registrations apply.
   */
  async catalog(agent: Agent): Promise<SlashCatalog> {
    const commands = this.commands()?.list(agent) ?? []
    const skills = await this.userSkills(agent)
    return {
      commands: commands.map(({ name, description }) => ({ name, description })),
      skills: skills.map(({ name, description }) => ({ name, description })),
    }
  }

  /**
   * Resolve a message that begins with `/name`.
   *
   * @param agent - the agent the message is addressed to.
   * @param text - the message as the person typed it.
   * @returns the command or skill it names, or undefined for ordinary text.
   */
  async resolve(agent: Agent, text: string): Promise<SlashAction | undefined> {
    const line = text.trimStart()
    const name = GESTURE.exec(line)?.[1]
    if (name === undefined) return undefined
    const commands = this.commands()
    if (commands?.find(agent, name) !== undefined) {
      return {
        kind: 'command',
        name,
        run: async (signal) => {
          const execution = await commands.execute(agent, line, [], signal)
          return execution?.result ?? { kind: 'error', text: `Command /${name} is no longer available.` }
        },
      }
    }
    const registry = this.skills()
    if (registry === undefined || !isSkillName(name)) return undefined
    const lookup = { scope: agent, cwd: await this.cwd(agent) }
    const summary = (await registry.list(lookup)).find((skill) => skill.name === name)
    if (summary === undefined || !isUserInvocable(summary)) return undefined
    const skill = await registry.get(name, lookup)
    if (skill === undefined || !isUserInvocable(skill)) return undefined
    return {
      kind: 'skill',
      name,
      message: createUserMessage({
        content: [{ type: 'text', text: renderSkillContent(skill) }],
        source: { kind: 'skill-invocation', name, form: 'instructions' },
      }),
    }
  }

  private async userSkills(agent: Agent): Promise<readonly SkillSummary[]> {
    const registry = this.skills()
    if (registry === undefined) return []
    return (await registry.list({ scope: agent, cwd: await this.cwd(agent) })).filter(isUserInvocable)
  }

  /** The agent's working directory, which selects project skills. */
  private async cwd(agent: Agent): Promise<string | undefined> {
    const directory = this.ctx.get('workingDirectory') as WorkingDirectory | undefined
    return directory?.ensure(agent)
  }

  private commands(): CommandRuntime | undefined {
    return this.ctx.get('commands') as CommandRuntime | undefined
  }

  private skills(): SkillRegistry | undefined {
    return this.ctx.get('skills') as SkillRegistry | undefined
  }
}
