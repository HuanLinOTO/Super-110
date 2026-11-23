import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/index.ts'
import { threadKey, type ThreadRef, type Ticket } from '../src/domain/model.ts'
import type { InboundEvent, OutboundMessage, SourceFactory } from '../src/source/contract.ts'
import { Orchestrator } from '../src/service.ts'

/**
 * Two Supers in one process, and the turn state that must not cross.
 *
 * A Bot *is* its Super, so "which conversation woke this turn" and "did this
 * turn use the one exit" are facts about one Super. While they were single
 * fields on the orchestrator they were facts about the process: one Bot owing a
 * reply made another Bot's untargeted reply ambiguous, and one Bot's delivery
 * silenced the other's unanswered-turn reminder.
 *
 * The Bot's debt is seeded rather than arrived at: nothing wakes a Bot's Super
 * from an inbound message yet — a NearBot conversation reaches a worker, not a
 * Super — but the reminder reads exactly this map and this counter, so the
 * isolation has to hold for it today.
 */

function config(): Config {
  return {
    stateDir: '',
    maxWorkers: 2,
    heartbeatTimeoutMs: 60_000,
    workerTurnTimeoutMs: 600_000,
    workerStallTimeoutMs: 180_000,
    backgroundJobLimitMs: 1_800_000,
    superTurnTimeoutMs: 900_000,
    watchdogIntervalMs: 5000,
    maxToolRounds: 20,
    workerWorkspace: '',
    leadUpCount: 8,
    md2imgMaxMarkdownChars: 8_000,
    maxOutputTokens: 32_768,
    workerReasoningEffort: 'high',
    permissionPreset: 'workspace-write',
    workerAgentPreset: 'super110-worker',
    superAgentPreset: 'super110-router',
    owners: [],
    adminOnlyGroups: [],
    persona: '',
    listen: ['mem:default:group:100', 'mem:default:group:200'],
  }
}

interface ToolLike {
  name: string
  execute(args: Record<string, unknown>): Promise<Record<string, unknown>>
}

/** One opened Super session: its agent, its own tool registry, what was said to it. */
interface Session {
  readonly agent: { status: string; whenIdle: () => Promise<void> }
  readonly tools: Map<string, ToolLike>
  readonly inbox: string[]
  goIdle: () => void
}

function harness() {
  const delivered: { thread: ThreadRef; message: OutboundMessage }[] = []
  const sessions: Session[] = []
  // The scope a setup() call is running for: the fake registry is one object for
  // the whole graph, so registrations are routed to the session being opened.
  let opening: Session | undefined

  const open = (id: string): Session => {
    let release: () => void = () => {}
    const idle = new Promise<void>((resolve) => {
      release = resolve
    })
    const tools = new Map<string, ToolLike>()
    const inbox: string[] = []
    const session: Session = {
      agent: {
        status: 'idle',
        session: { id, header: { createdAt: 0 } },
        followup: (message: { content?: { type: string; text?: string }[] }) => {
          inbox.push((message.content ?? []).map((part) => part.text ?? '').join(' '))
        },
        cancel: () => {},
        whenIdle: () => idle,
      } as unknown as Session['agent'],
      tools,
      inbox,
      goIdle: () => release(),
    }
    sessions.push(session)
    return session
  }

  const opened = (setup: ((c: Context) => void) | undefined): Session => {
    const session = sessions[sessions.length - 1]!
    opening = session
    try {
      setup?.(ctx as unknown as Context)
    } finally {
      opening = undefined
    }
    return session
  }

  const ctx = {
    workspaceRegistry: { create: async (path: string) => ({ path, attachSession: async () => {}, detachSession: async () => {} }) },
    agents: {
      resume: async (o: { resumeSessionId?: string; setup?: (c: Context) => void }) => {
        open(String(o.resumeSessionId))
        return { agent: opened(o.setup).agent, dispose: async () => {} }
      },
      create: async (o: { sessionId?: string; setup?: (c: Context) => void }) => {
        open(String(o.sessionId))
        return { agent: opened(o.setup).agent, dispose: async () => {} }
      },
    },
    permissionPresets: { set: () => {} },
    sessionTitle: { rename: () => {} },
    systemPrompt: { getSectionOrder: () => 0, getContextOrder: () => 0, section: () => {}, context: () => () => {} },
    tools: {
      register: (definition: ToolLike) => {
        opening?.tools.set(definition.name, definition)
        return () => {}
      },
    },
    subagents: { startActivation: async () => ({ childId: 'w', result: Promise.resolve({ stopReason: 'completed', output: [] }), dispose: async () => {} }), sendMessage: async () => {}, interrupt: () => {} },
    get: () => undefined,
  } as unknown as Context

  const source: SourceFactory = {
    kind: 'mem',
    create: (instance) => ({
      kind: 'mem',
      instance,
      start: async () => {},
      stop: async () => {},
      deliver: async (thread, message) => {
        delivered.push({ thread, message })
        return { thread }
      },
    }),
  }

  const service = new Orchestrator({ ctx, config: config(), stateDir: '/tmp/super110' })
  return { service, sessions, delivered, source }
}

const groupA: ThreadRef = { source: 'mem', instance: 'default', channel: 'group', channelId: '100', channelName: '甲群' }
const groupB: ThreadRef = { source: 'mem', instance: 'default', channel: 'group', channelId: '200', channelName: '乙群' }
const botId = '22222222-2222-4222-8222-222222222222'

function event(thread: ThreadRef): InboundEvent {
  return {
    eventId: 'm-' + thread.channelId,
    thread,
    sender: { id: '1', name: '某甲' },
    text: '在吗',
    attachments: [],
    addressed: true,
    origin: 'person',
  }
}

/** Let the idle handler's promise chain run to completion. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
}

/** The deployment's own Super first, then the Bot's: the order they open in. */
async function ready() {
  const h = harness()
  await h.service.start()
  const resident = h.service['contextOf'](undefined)
  const bot = h.service['contextOf'](botId)
  await bot.session.ensure()
  h.service.registerSource(h.source)
  await h.service.startSource('mem', 'default', {})
  const [residentSession, botSession] = h.sessions
  if (residentSession === undefined || botSession === undefined) throw new Error('both Supers should have opened')
  const replyIn = (session: Session): ToolLike => {
    const reply = session.tools.get('super110_reply')
    if (reply === undefined) throw new Error('super110_reply was not registered')
    return reply
  }
  return { ...h, resident, bot, residentSession, botSession, replyIn }
}

describe('two Supers keep their turn state apart', () => {
  it('answers inside the Super that was woken, not the other one', async () => {
    const h = await ready()
    // A person asks in group A: the resident Super owes that group, and its
    // turn is about that group.
    await h.service.ingest('mem', 'default', event(groupA))
    // The Bot's Super is woken about group B by a notice that names it — the
    // only wake path that carries a Bot today.
    h.service.notify('下属汇报', '下属汇报', groupB, botId)
    // The Bot also owes B an answer. Nothing arms that from a person yet.
    h.bot.awaitingReply.set(threadKey(groupB), groupB)

    const residentReply = await h.replyIn(h.residentSession).execute({ text: '甲群的进展', kind: 'progress' })
    expect(residentReply['ok']).toBe(true)
    // Two questions were owed in this process; only one of them by this Super,
    // and refusing here as "ambiguous" is the bug this test exists for.
    expect(residentReply['reason']).toBeUndefined()
    expect(h.delivered[0]?.thread.channelId).toBe('100')

    const botReply = await h.replyIn(h.botSession).execute({ text: '乙群的进展', kind: 'progress' })
    expect(botReply['ok']).toBe(true)
    expect(botReply['reason']).toBeUndefined()
    expect(h.delivered[1]?.thread.channelId).toBe('200')

    // Each Super still owes exactly its own conversation, and each counted its
    // own reply: a progress line answers nobody, so both debts stand.
    expect([...h.resident.awaitingReply.keys()]).toEqual([threadKey(groupA)])
    expect([...h.bot.awaitingReply.keys()]).toEqual([threadKey(groupB)])
    expect(h.resident.repliesSent).toBe(1)
    expect(h.bot.repliesSent).toBe(1)
    // The resident's answer did not retire the Bot's turn target, and the
    // Bot's notice did not move the resident's.
    expect(h.bot.turnThread === undefined ? '' : threadKey(h.bot.turnThread)).toBe(threadKey(groupB))
    expect(h.resident.turnThread === undefined ? '' : threadKey(h.resident.turnThread)).toBe(threadKey(groupA))
  })

  it('wakes the Bot that owns a finished ticket, and names its conversation', async () => {
    const h = await ready()
    const ticket: Ticket = {
      id: 'tk-nearbot',
      revision: 2,
      goal: '整理周报',
      status: 'open',
      priority: 'normal',
      budget: { maxTurns: 30, wallMs: 600_000 },
      threads: [{ key: threadKey(groupB), thread: groupB }],
      originTriggerId: 'nearbot/ticket',
      reports: [{ kind: 'ready', text: '写好了', at: 1 }],
      // What makes the ticket a Bot's: the same binding the spawner reads when
      // it picks the parent of the worker.
      external: { botId, persona: '' },
      heartbeatAt: 1,
      createdAt: 1,
      updatedAt: 1,
    }
    h.service['nudgeSuper']([ticket])

    // The result is that Bot's to deliver, so that Bot is the one woken — with
    // the ticket's only conversation as the default target.
    expect(h.botSession.inbox).toHaveLength(1)
    expect(h.botSession.inbox[0]).toContain('tk-nearbot')
    expect(h.residentSession.inbox).toHaveLength(0)
    expect(h.bot.turnThread === undefined ? '' : threadKey(h.bot.turnThread)).toBe(threadKey(groupB))
  })

  it('still reminds a Bot that went silent after the other Super replied', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event(groupA))
    h.service.notify('下属汇报', '下属汇报', groupB, botId)
    h.bot.awaitingReply.set(threadKey(groupB), groupB)

    // The Bot's turn ends having sent nothing, so the reminder is armed for it.
    h.service['remindUnansweredTurn'](h.bot, h.botSession.agent, groupB)
    // Another Super answers its own group in the meantime.
    const sent = await h.replyIn(h.residentSession).execute({ text: '甲群的回答' })
    expect(sent['ok']).toBe(true)

    // The reply counter the reminder reads is per Super, so the resident's
    // conclusion must not be mistaken for the Bot having spoken.
    h.botSession.goIdle()
    await settle()

    // The Bot's inbox holds the notice that woke it, and then the reminder.
    expect(h.botSession.inbox).toHaveLength(2)
    expect(h.botSession.inbox[1]).toContain('一条消息都没发')
    expect(h.botSession.inbox[1]).toContain('mem:default:group:200')
    // The resident Super heard the person, and nothing else.
    expect(h.residentSession.inbox).toHaveLength(1)
  })
})
