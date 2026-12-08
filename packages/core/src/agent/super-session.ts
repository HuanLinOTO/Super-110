/**
 * The one resident session that is Super-110.
 *
 * Everything a person says lands here, from every group on every platform, and
 * nothing else may create a second one — that shared context is the point: the
 * bot remembers a conversation in one group while working in another. The
 * session is not disposable state, so it is resumed rather than recreated after
 * a restart; identity is a fixed, durable id.
 *
 * @module @super110/core/agent/super-session
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import { defaultRoute } from './default-route.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-permission-presets'
import type {} from '@deepseek-ai/dsh-session-title'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-workspace'
import './message-source.ts'
import {
  IDENTITY_RULE,
  PERSONA,
  PERSONA_SECTION,
  SEND_RULES,
  SENSITIVE_RULE,
  fillName,
  renderOwnerRule,
  renderSelfRule,
} from '../prompt/persona.ts'
import { errorMessage } from '../error.ts'

/** Durable identity of the resident session; stable across restarts on purpose. */
/** Seed id, used on a first boot and replaced after a reset. */
export const SUPER_SESSION_ID = 'super110-super'

/**
 * Where the current session id lives.
 *
 * A fixed id was the first design, and it made "forget this conversation"
 * impossible: the session *is* the conversation, and DSH has no delete. So the
 * id is state — reset writes a new one, and the old session is never opened
 * again.
 */
const SESSION_ID_FILE = 'session-id'

/**
 * How long a busy write lease is waited out, and how many times.
 *
 * Six 250 ms steps cover the shutdown of a previous process without turning a
 * genuinely held session into a half-minute startup hang.
 */
const LEASE_ATTEMPTS = 6
const LEASE_RETRY_MS = 250



/**
 * Whether the failure is somebody else holding the session's write lease.
 *
 * Matched by name rather than by class: the error is thrown by the session
 * persistence backend, which a deployment may swap, and importing its class
 * would tie this package to one backend's identity.
 */
function isLeaseConflict(error: unknown): boolean {
  return error instanceof Error && error.name === 'SessionAlreadyOwnedError'
}

/** Read the current id, seeding the file on a first boot. */
function readOrSeedSessionId(file: string, seed: string): string {
  // The state directory may not exist yet: a first boot constructs this class
  // before anything has had a reason to create it.
  mkdirSync(dirname(file), { recursive: true })
  try {
    const raw = readFileSync(file, 'utf8').trim()
    if (raw !== '') return raw
  } catch {
    // First boot, or the file was cleared: seed it below.
  }
  writeFileSync(file, seed, 'utf8')
  return seed
}

/**
 * The title the resident session carries in the WebUI session list.
 *
 * A bare name told a reader nothing: the sidebar lists every session this
 * machine ever opened, and a name with no date in it cannot be told apart from
 * the one a restart created a minute ago.
 *
 * The timestamp comes from the session's own header rather than from the clock,
 * so resuming an old session keeps the date it was born with instead of
 * drifting to today on every boot — and it is the one field dsh writes once and
 * never moves.
 *
 * @param at - the session's creation time, epoch milliseconds.
 * @returns `[Super] 2026-11-12 12:05`.
 */
export function superTitle(at: number): string {
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return '[Super] ' + date.getFullYear() + '-' + pad(date.getMonth() + 1) + '-' + pad(date.getDate()) +
    ' ' + pad(date.getHours()) + ':' + pad(date.getMinutes())
}

/** Section orders are absolute and spaced, so a later section can slot between. */
const ORDER = { sensitive: 1, send: 2, identity: 3, owner: 4 } as const

export interface SuperSessionOptions {
  readonly ctx: Context
  readonly stateDir: string
  readonly botId?: string | undefined
  /** The name its platforms show, and the one a session is titled with. */
  readonly botName?: string | undefined
  /**
   * What the bot calls itself in the persona. `{{name}}` in that text becomes
   * this, so a deployment renames itself in one field instead of editing prose.
   */
  readonly selfName?: string | undefined
  readonly model?: { provider: string; model: string } | undefined

  readonly maxTokens: number
  readonly owners: readonly string[]
  /**
   * Overrides the built-in persona when non-empty.
   *
   * A deployment that wants its own character should not have to publish a
   * patched package for it: the persona is the one prompt section an operator
   * is expected to rewrite.
   */
  readonly persona?: string
  readonly permissionPreset: string
  /**
   * Preset this session is created with. Empty means "inherit the host's
   * default assembly", which is how a deployment without our bundles runs.
   */
  readonly agentPreset?: string
  /**
   * Install the agent-scoped tools. Called inside `setup`, so a registration
   * lives exactly as long as this session does and a re-open installs a fresh
   * set instead of stacking a second one.
   */
  readonly installTools?: (agentCtx: Context) => void
  /**
   * Rendered on every request: what the system is currently doing.
   *
   * One session carries every group's conversation and every ticket's progress,
   * so without this the model would have to remember work it started hours ago
   * in a thread it is no longer looking at. Returning an empty string omits the
   * section entirely, which keeps an idle bot's prompt small.
   */
  readonly situationalContext?: () => string
  /**
   * How to talk in the conversation currently in front of the model.
   *
   * A function rather than text because it changes with the channel, and the
   * channel changes with every message.
   */
  readonly channelStyle?: () => string
  /**
   * The accounts this bot is signed in as, one line per platform.
   *
   * A function, not a value: a source knows its own identity only after it has
   * connected, and a session opened before the first connection would otherwise
   * cache "I have no account" for its whole life.
   */
  readonly selfIdentity?: () => readonly string[]
}

export class SuperSession {
  private handle: AgentHandle | undefined
  private opening: Promise<AgentHandle> | undefined
  private disposal: Promise<void> | undefined
  private profile: Pick<SuperSessionOptions, 'botName' | 'selfName' | 'persona' | 'model'>

  /**
   * Plugins that contribute to the resident agent's own scope.
   *
   * A plugin's `apply` runs before the first message arrives, so the agent
   * usually does not exist yet. Hooks therefore wait for {@link open}, which
   * re-runs them after a reset — the scope is per-agent, and a retired session
   * takes its prompt registry with it.
   */
  private readonly agentHooks: ((agentCtx: Context) => void)[] = []
  /** The live agent scope, once {@link open} has run. */
  private agentCtx: Context | undefined

  private readonly idFile: string
  private currentId: SessionId

  constructor(private readonly options: SuperSessionOptions) {
    this.profile = options
    this.idFile = join(options.stateDir, SESSION_ID_FILE)
    this.currentId = brandString<SessionId>(readOrSeedSessionId(this.idFile, this.baseId))
  }

  private get baseId(): string {
    return this.options.botId === undefined ? SUPER_SESSION_ID : 'super110-bot-' + this.options.botId
  }

  /** The session this instance is currently driving. */
  get sessionId(): SessionId {
    return this.currentId
  }

  /**
   * Forget the conversation: retire this session and start a fresh one.
   *
   * DSH has no "delete session", and faking one by removing files would leave
   * a running agent holding a log nobody can read. Archiving is the honest
   * move — the record stays, the bot stops reading it, and the WebUI shows it
   * where old conversations belong.
   *
   * @returns the id that replaced it.
   */
  async reset(): Promise<SessionId> {
    const retired = this.currentId
    await this.dispose()
    try {
      await this.options.ctx.workspaceRegistry.archiveSession(retired)
    } catch {
      // A registry without archiving (a test double, an older host) must not
      // stop the reset: the session is already retired either way.
    }
    const suffix = this.options.botId === undefined ? '-' : '--reset-'
    this.currentId = brandString<SessionId>(this.baseId + suffix + Date.now().toString(36))
    writeFileSync(this.idFile, this.currentId, 'utf8')
    return this.currentId
  }

  /** The live session, once {@link ensure} has run. */
  peek(): Agent | undefined {
    return this.handle?.agent
  }

  async updateProfile(profile: Pick<SuperSessionOptions, 'botName' | 'selfName' | 'persona' | 'model'>): Promise<void> {
    const agent = (this.handle ?? await this.opening)?.agent
    if (agent !== undefined) {
      if (profile.model?.provider !== this.profile.model?.provider || profile.model?.model !== this.profile.model?.model) {
        const model = profile.model ?? defaultRoute(this.options.ctx)
        if (model?.provider === undefined || model.model === undefined) throw new Error('super110: no default model is configured')
        const reasoningEffort = 'reasoningEffort' in model ? model.reasoningEffort : undefined
        await agent.model.select({ provider: model.provider, model: model.model, ...(reasoningEffort === undefined ? {} : { reasoningEffort }) })
      }
      if (profile.botName !== this.profile.botName) {
        this.options.ctx.sessionTitle.rename(agent.session, profile.botName?.trim() || superTitle(agent.session.header.createdAt))
      }
    }
    this.profile = profile
  }

  /**
   * Run a contribution against the resident agent's scope: prompt sections,
   * runtime contexts, tools.
   *
   * This is the only seam a feature package needs. Everything a feature adds
   * to the bot's own conversation — a memory index in the prompt, a recall
   * tool — has to land on *this* agent's registry rather than the global one,
   * because the global layer is inherited by every worker as well.
   *
   * A hook runs on every scope opened while it is subscribed, including the
   * one already live when it registers: an operator who adds a package to a
   * running process should see the effect without a restart, and a reset that
   * replaces the scope must not leave the new conversation without it.
   *
   * @param hook - receives the agent's scoped context.
   * @returns a disposer that stops the hook from running on later scopes.
   *   Contributions already installed belong to the agent and are not retracted.
   */
  useAgent(hook: (agentCtx: Context) => void): () => void {
    this.agentHooks.push(hook)
    if (this.agentCtx !== undefined) hook(this.agentCtx)
    return () => {
      const at = this.agentHooks.indexOf(hook)
      if (at >= 0) this.agentHooks.splice(at, 1)
    }
  }

  /**
   * Open the resident session, or return the one already open.
   *
   * Concurrent callers share one attempt: two inbound messages racing at
   * startup must not each create a session.
   *
   * @returns the live handle.
   */
  async ensure(): Promise<AgentHandle> {
    await this.admit()
    if (this.handle) return this.handle
    if (!this.opening) {
      this.opening = this.open().finally(() => {
        this.opening = undefined
      })
    }
    return this.opening
  }

  /** Release the session. Idempotent; the next {@link ensure} opens a fresh one. */
  async dispose(): Promise<void> {
    if (this.disposal) return this.disposal
    const handle = this.handle
    this.handle = undefined
    // The scope dies with the agent; the next open installs a fresh one and
    // re-runs every subscribed hook.
    this.agentCtx = undefined
    this.disposal = (async () => {
      if (handle) await handle.dispose()
    })().finally(() => {
      this.disposal = undefined
    })
    return this.disposal
  }

  /**
   * Lift an external archive off the resident session before waking it.
   *
   * An archive is a durable gate, not a pause: the workspace registry makes
   * `agent/pre-step` reject, so every turn ends `blocked` before a request is
   * ever made — no reply, no error, and nothing in the log to look at. A person
   * can archive any session from the WebUI, and doing it to this one leaves the
   * bot connected and permanently mute. This session is ours, so a wake takes it
   * back instead of inheriting that silence.
   */
  private async admit(): Promise<void> {
    const registry = this.options.ctx.workspaceRegistry
    const sessionId = this.currentId
    // A registry without an archive set (an older host, a test double) has
    // nothing to lift, so it must not turn into a wake-up failure.
    if (!(registry.archivedSessionIds ?? []).includes(sessionId)) return
    await registry.unarchiveSession(sessionId)
    console.warn(`[super110] session ${sessionId} was archived; unarchived it so the bot can answer`)
  }

  private async open(): Promise<AgentHandle> {
    const { ctx, stateDir } = this.options
    const sessionId = this.currentId
    // The workspace registry resolves the path with realpath, so the directory
    // must exist first. Creating it here keeps the guarantee local to the one
    // place that knows the path.
    const workspacePath = join(stateDir, 'super')
    mkdirSync(workspacePath, { recursive: true })
    const workspace = await ctx.workspaceRegistry.create(workspacePath)
    // The route comes from the harness's own default selection — the one place
    // a person picks a model — read at open time, so there is still exactly one
    // answer to "which model is the bot on" and it is not this package's.
    //
    // It has to be *given*, not merely omitted. A resumed session remembers the
    // selection recorded in its log; a fresh one has no log to remember it in,
    // and an agent with neither throws "has no provider/model". Omitting it was
    // fine while the resident session was always resumed — then "delete the
    // conversation" created the first genuinely new session in the process's
    // life, and the bot could not answer until a restart.
    const route = this.profile.model ?? defaultRoute(ctx)
    const agentOptions = {
      maxTokens: this.options.maxTokens,
      ...(route === undefined ? {} : route),
    }
    const setup = (agentCtx: Context): void => {
      this.agentCtx = agentCtx
      this.installPrompt(agentCtx)
      this.options.installTools?.(agentCtx)
      // Last, so a feature package sees the kernel's own sections and tools
      // already in place.
      for (const hook of this.agentHooks) hook(agentCtx)
    }

    // A resumed session keeps its history; only the first boot creates one.
    const resume = (): Promise<AgentHandle> => ctx.agents.resume({ resumeSessionId: sessionId, agentOptions, setup })
    let handle: AgentHandle | undefined
    let resumeError: unknown
    for (let attempt = 0; handle === undefined; attempt += 1) {
      try {
        handle = await resume()
      } catch (error) {
        resumeError = error
        // The write lease is a kernel lock on the session directory, and its
        // holder releases it by closing the session — so a busy lease is a
        // window, not a verdict. At startup the holder is often the previous
        // process of this very bot, still shutting down. Giving up here left the
        // resident session unopened for the rest of the process's life: the bot
        // stayed connected and mute, and one warn line at startup was the whole
        // record of it.
        if (!isLeaseConflict(error) || attempt >= LEASE_ATTEMPTS) break
        await new Promise((resolve) => setTimeout(resolve, LEASE_RETRY_MS))
      }
    }
    if (handle === undefined) {
      // Creating is only right when the log is genuinely absent. A busy lease is
      // not absence: create would hit 'already exists' and bury the holder — the
      // one fact that says who has to stop — under a compound error.
      if (isLeaseConflict(resumeError)) {
        throw new Error(
          'session "' + sessionId + '" is still held by another writer after ' + LEASE_ATTEMPTS +
            ' retries; another Super-110 process is probably running against ' + stateDir,
          { cause: resumeError },
        )
      }
      // Swallowing the resume error turned every other failure into
      // 'SessionAlreadyExistsError' — the session was there, the setup threw,
      // and the log blamed the id instead of the cause.
      const preset = (this.options.agentPreset ?? '').trim()
      try {
        handle = await ctx.agents.create({
          sessionId,
          agentOptions,
          meta: { cwd: workspace.path, ...(preset === '' ? {} : { agentPreset: preset }) },
          setup,
        })
      } catch (createError) {
        throw new Error(
          'resident session ' + sessionId + ' could neither be resumed (' +
            errorMessage(resumeError) + ') nor created (' + errorMessage(createError) + ')',
          { cause: resumeError },
        )
      }
    }

    try {
      // attachSession is how the session shows up in the WebUI sidebar. A resume
      // may already have it attached, which is not an error.
      await workspace.attachSession(sessionId).catch(() => undefined)
      ctx.permissionPresets.set(handle.agent.session, this.options.permissionPreset)
      if (this.profile.model !== undefined) await handle.agent.model.select(this.profile.model)
      ctx.sessionTitle.rename(handle.agent.session, this.profile.botName?.trim() || superTitle(handle.agent.session.header.createdAt))
    } catch (error) {
      await handle.dispose().catch(() => undefined)
      throw error
    }

    this.handle = handle
    return handle
  }

  /**
   * Install the prompt sections on the agent's own scope.
   *
   * The persona section is scope-only — registering it globally collides with
   * the prompt registry's own default — so it belongs here rather than in the
   * plugin's `apply`.
   */
  private installPrompt(agentCtx: Context): void {
    const prompt = agentCtx.systemPrompt
    prompt.section({
      name: PERSONA_SECTION,
      order: prompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX'),
      // Read per request: a rename takes effect on the next turn, and the
      // placeholder keeps the prose saying the same name everything else says.
      text: () => fillName(this.profile.persona?.trim() || PERSONA, this.profile.selfName),
    })
    prompt.section({ name: 'super110:sensitive', order: ORDER.sensitive, text: SENSITIVE_RULE })
    prompt.section({ name: 'super110:send-rules', order: ORDER.send, text: SEND_RULES })
    prompt.section({ name: 'super110:identity', order: ORDER.identity, text: IDENTITY_RULE })
    const owner = renderOwnerRule(this.options.owners)
    if (owner !== '') prompt.section({ name: 'super110:owner', order: ORDER.owner, text: owner })

    if (this.options.selfIdentity !== undefined) {
      prompt.context({
        name: 'super110:self',
        order: prompt.getContextOrder('SUBAGENT_DELEGATION') + 5,
        text: () => renderSelfRule(this.options.selfIdentity?.() ?? []),
      })
    }

    // Between the team identity block and the harness's own process facts: what
    // to say is a property of this conversation, and it has to be read after the
    // identity that decides who is speaking.
    if (this.options.channelStyle !== undefined) {
      prompt.context({
        name: 'super110:channel',
        order: prompt.getContextOrder('SUBAGENT_DELEGATION') + 10,
        text: () => this.options.channelStyle?.() ?? '',
      })
    }

    // A *context* rather than a section: it is re-evaluated per request, and an
    // empty result drops out instead of leaving a stale paragraph behind.
    if (this.options.situationalContext !== undefined) {
      prompt.context({
        name: 'super110:situation',
        order: prompt.getContextOrder('SUBAGENT_DELEGATION'),
        text: () => this.options.situationalContext?.() ?? '',
      })
    }
  }
}
