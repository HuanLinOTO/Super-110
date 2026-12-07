import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Config } from '../src/index.ts'
import type { ThreadRef } from '../src/domain/model.ts'
import { Orchestrator } from '../src/service.ts'
import { Super110 } from '../src/super110.ts'
import type { InboundEvent, Source } from '../src/source/contract.ts'

const group: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '20001' }

function config(overrides: Partial<Config> = {}): Config {
  return {
    stateDir: '',
    maxWorkers: 3,
    heartbeatTimeoutMs: 60_000,
    workerTurnTimeoutMs: 600_000,
    workerStallTimeoutMs: 180_000,
    backgroundJobLimitMs: 1_800_000,
    superTurnTimeoutMs: 900_000,
    maxToolRounds: 20,
    workerWorkspace: '',
    leadUpCount: 8,
    md2imgMaxMarkdownChars: 8_000,
    maxOutputTokens: 32_768,
    llmProvider: 'newapi',
    llmModel: 'GLM5.2N',
    superReasoningEffort: 'off',
    workerReasoningEffort: 'high',
    permissionPreset: 'workspace-write',
    workerAgentPreset: 'super110-worker',
    owners: [],
    adminOnlyGroups: [],
    persona: '',
    listen: ['20001', '10001'],
    ...overrides,
  }
}

interface Recorder {
  followups: { content: unknown; source: unknown }[]
  cancels: { cause: unknown; options: unknown }[]
  tools: string[]
  status: 'idle' | 'running'
}

type ToolExecute = (args: Record<string, unknown>) => Promise<unknown>

function makeService(
  options: { config?: Partial<Config>; status?: 'idle' | 'running'; storage?: boolean; captureTools?: (name: string, execute: ToolExecute) => void } = {},
) {
  const record: Recorder = { followups: [], cancels: [], tools: [], status: options.status ?? 'idle' }
  const table = {
    get: () => undefined,
    entries: () => new Map<string, unknown>().entries(),
    keys: () => new Map<string, unknown>().keys(),
    get size() {
      return 0
    },
    put: async () => {},
    delete: async () => true,
    deleteMany: async () => 0,
    update: async () => {
      throw new Error('unused')
    },
  }
  const domains: Record<string, unknown> = {
    super110_ticket: { name: 'super110_ticket', table: () => table, close: async () => {} },
  }
  const agent = {
    get status() {
      return record.status
    },
    session: { id: 'super110-super', header: { createdAt: 0 } },
    followup: (message: { content: unknown; source: unknown }) => {
      record.followups.push(message)
    },
    cancel: (cause: unknown, cancelOptions: unknown) => {
      record.cancels.push({ cause, options: cancelOptions })
    },
  }
  const ctx = {
    reflect: { provide: () => {} },
    workspaceRegistry: {
      create: async (path: string) => ({ path, attachSession: async () => {}, detachSession: async () => {} }),
    },
    agents: {
      get: () => undefined,
      resume: async (o: { setup?: (c: Context) => void }) => {
        o.setup?.(ctx as unknown as Context)
        return { agent, dispose: async () => {} }
      },
      create: async (o: { setup?: (c: Context) => void }) => {
        o.setup?.(ctx as unknown as Context)
        return { agent, dispose: async () => {} }
      },
    },
    permissionPresets: { set: () => {} },
    sessionTitle: { rename: () => {} },
    systemPrompt: {
      getSectionOrder: () => 0,
      getContextOrder: () => 0,
      section: () => {},
      context: () => () => {},
    },
    tools: {
      register: (definition: { name: string; execute: ToolExecute }) => {
        record.tools.push(definition.name)
        options.captureTools?.(definition.name, definition.execute)
        return () => {}
      },
    },
    ...(options.storage === true
      ? { get: (name: string, _strict?: boolean) => (name === 'storageDomain' ? { open: async (spec: { name: string }) => domains[spec.name] } : undefined) }
      : {}),
  } as unknown as Context

  const service = new Orchestrator({ ctx, config: config(options.config), stateDir: '/tmp/super110' })
  return { service, record, ctx }
}

function event(overrides: Partial<InboundEvent> = {}): InboundEvent {
  return {
    eventId: 'msg-1',
    thread: group,
    sender: { id: '10001', name: '某甲' },
    text: '这个页面白屏了',
    attachments: [],
    addressed: true,
    origin: 'person',
    ...overrides,
  }
}

describe('Super110 ingest', () => {
  it('wakes the model for an addressed message in a listened group', async () => {
    const { service, record } = makeService()
    expect(await service.ingest('onebot', 'default', event())).toBe('woken')
    expect(record.followups).toHaveLength(1)
  })

  it('carries the conversation context into the follow-up, which is what a worker later needs', async () => {
    const { service, record } = makeService()
    await service.ingest('onebot', 'default', event())
    const content = record.followups[0]?.content as { type: string; text: string }[]
    expect(content[0]?.text).toContain('channel_id="20001"')
    expect(content[0]?.text).toContain('sender="某甲(10001)"')
  })

  it('says so in the log when it drops something, because silence is not an answer', async () => {
    const logged: string[] = []
    const original = console.log
    console.log = (...parts: unknown[]) => {
      logged.push(parts.map((p) => String(p)).join(' '))
    }
    try {
      const { service } = makeService()
      await service.ingest('onebot', 'default', event({ thread: { ...group, channelId: '999' } }))
    } finally {
      console.log = original
    }
    expect(logged.some((line) => line.includes('dropped not-listening'))).toBe(true)
  })

  it('drops an unlistened group without touching the agent at all', async () => {
    const { service, record } = makeService()
    const outcome = await service.ingest('onebot', 'default', event({
      thread: { ...group, channelId: '999' },
    }))
    expect(outcome).toBe('dropped-not-listening')
    expect(record.followups).toHaveLength(0)
  })

  it('drops the bot\'s own message so it cannot answer itself', async () => {
    const { service, record } = makeService()
    expect(await service.ingest('onebot', 'default', event({ origin: 'bot' }))).toBe('dropped-self')
    expect(record.followups).toHaveLength(0)
  })

  it('drops a replay of the same platform message id', async () => {
    const { service, record } = makeService()
    await service.ingest('onebot', 'default', event())
    expect(await service.ingest('onebot', 'default', event())).toBe('dropped-duplicate')
    expect(record.followups).toHaveLength(1)
  })

  it('drops ambient chatter nobody addressed to the bot', async () => {
    const { service, record } = makeService()
    expect(await service.ingest('onebot', 'default', event({ addressed: false }))).toBe('dropped-ambient')
    expect(record.followups).toHaveLength(0)
  })

  it('interrupts a running turn and keeps its queued work', async () => {
    const { service, record } = makeService({ status: 'running' })
    await service.ingest('onebot', 'default', event())
    expect(record.cancels).toHaveLength(1)
    expect(record.cancels[0]?.cause).toEqual({ kind: 'user' })
    expect(record.cancels[0]?.options).toEqual({ keepInbox: true })
    // The new message still goes in, after the cancel.
    expect(record.followups).toHaveLength(1)
  })

  it('does not cancel an idle driver, because there is nothing to interrupt', async () => {
    const { service, record } = makeService({ status: 'idle' })
    await service.ingest('onebot', 'default', event())
    expect(record.cancels).toHaveLength(0)
  })

  it('registers exactly one outbound tool and the orchestration tools', async () => {
    const { service, record } = makeService()
    await service.start()
    expect([...record.tools].sort()).toEqual(
      ['super110_cancel', 'super110_dispatch', 'super110_forward', 'super110_history', 'super110_peek', 'super110_reply', 'super110_retry', 'super110_status', 'super110_tell', 'super110_wait'].sort(),
    )
    // Nothing that would let Super do the work itself: the only "send" tool is
    // reply, and the only "work" tools hand the work to someone else.
    expect(record.tools.filter((name) => name === 'super110_reply')).toHaveLength(1)
  })

  it('opens the resident session once across many messages', async () => {
    const { service, record } = makeService()
    await service.ingest('onebot', 'default', event({ eventId: 'a' }))
    await service.ingest('onebot', 'default', event({ eventId: 'b' }))
    expect(record.followups).toHaveLength(2)
    expect(service.session.peek()).toBeDefined()
  })
})

describe('Proactive asides', () => {
  it('interrupts at once when the deployment asked for that', async () => {
    const { service, record } = makeService({ config: { proactiveDelivery: 'immediate' } })
    await service.ingest('onebot', 'default', event())
    service.hold('<notice>那边白屏了</notice>', '投机', group)
    expect(record.followups).toHaveLength(2)
  })

  it('holds an aside until a person starts the next turn, then says it once', async () => {
    const { service, record } = makeService({ config: { proactiveDelivery: 'next-turn' } })
    service.hold('<notice>那边白屏了</notice>', '投机', group)
    expect(record.followups).toHaveLength(0)

    await service.ingest('onebot', 'default', event())
    expect(record.followups).toHaveLength(1)
    const text = (record.followups[0]?.content as { text: string }[])[0]?.text ?? ''
    expect(text).toContain('那边白屏了')
    // The person's own message is still what the turn is for.
    expect(text).toContain('这个页面白屏了')

    await service.ingest('onebot', 'default', event({ eventId: 'msg-2' }))
    const later = (record.followups[1]?.content as { text: string }[])[0]?.text ?? ''
    expect(later).not.toContain('那边白屏了')
  })

  it('does not ride a wake this deployment raised itself', async () => {
    const { service, record } = makeService({ config: { proactiveDelivery: 'next-turn' } })
    service.hold('<notice>那边白屏了</notice>', '投机', group)
    await service.ingest('onebot', 'default', event({ origin: 'wake' }))
    const text = (record.followups[0]?.content as { text: string }[])[0]?.text ?? ''
    expect(text).not.toContain('那边白屏了')
  })

  it('keeps a bounded handful, so a silent week is not an essay', async () => {
    const { service, record } = makeService({ config: { proactiveDelivery: 'next-turn' } })
    for (let index = 0; index < 20; index += 1) service.hold('<notice>第 ' + String(index) + ' 条</notice>', '投机')
    await service.ingest('onebot', 'default', event())
    const text = (record.followups[0]?.content as { text: string }[])[0]?.text ?? ''
    expect(text).toContain('第 19 条')
    expect(text).not.toContain('第 0 条')
  })
})

function sourceOf(onDeliver: (text: string) => void, onStart?: () => void) {
  return (instance: string) => ({
    kind: 'onebot',
    instance,
    start: async () => {
      onStart?.()
    },
    stop: async () => {},
    deliver: async (thread: ThreadRef, message: { text?: string }) => {
      onDeliver(message.text ?? '')
      return { thread, messageId: 'm-1' }
    },
  })
}

describe('Bot registry', () => {
  it('requires the resident turn to match the source for turn-scoped actions', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-bots-'))
    const { ctx } = makeService()
    const nearbot: ThreadRef = { source: 'nearbot', instance: 'chat', channel: 'session', channelId: 'chat-1' }
    const service = new Super110(ctx, { stateDir, config: config({
      bots: [{ id: 'alpha' }],
      listen: ['onebot:default:group:20001', 'nearbot:chat:session:chat-1'],
    }) })
    try {
      service.registerSource({ kind: 'onebot', create: sourceOf(() => {}) })
      service.registerSource({ kind: 'nearbot', create: (instance) => ({ ...sourceOf(() => {})(instance), kind: 'nearbot' }) })
      await service.start()
      await service.startSource('onebot', 'default', {}, 'alpha')
      await service.startSource('nearbot', 'chat', {}, 'alpha')
      const id = service.bots.get('alpha')!.session.sessionId
      const turnSource = () => service.sourceForSession(id, 'nearbot', { requireCurrentTurn: true })
      expect(turnSource()).toBeUndefined()
      expect(await service.ingest('onebot', 'default', event())).toBe('woken')
      expect(service.sourceForSession(id, 'nearbot')?.instance).toBe('chat')
      expect(turnSource()).toBeUndefined()
      expect(await service.ingest('nearbot', 'chat', event({ eventId: 'nearbot-1', thread: nearbot }))).toBe('woken')
      expect(turnSource()?.instance).toBe('chat')
    } finally {
      await service.dispose()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('keeps an offline bound room ambiguous and exposes its instance for reconnect', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-bots-'))
    let reply: ToolExecute | undefined
    const { ctx } = makeService({ captureTools: (name, execute) => {
      if (name === 'super110_reply') reply = execute
    } })
    const service = new Super110(ctx, { stateDir, config: config({
      bots: [{ id: 'alpha' }],
      listen: ['onebot:left:group:42', 'onebot:right:group:42'],
    }) })
    let offline = true
    const sent: string[] = []
    try {
      service.registerSource({ kind: 'onebot', create: (instance) => ({
        ...sourceOf(() => sent.push(instance))(instance),
        start: async () => {
          if (instance === 'right' && offline) throw new Error('offline')
        },
      }) })
      await service.start()
      await service.startSource('onebot', 'left', {}, 'alpha')
      await expect(service.startSource('onebot', 'right', {}, 'alpha')).rejects.toThrow('offline')
      const bot = service.bots.get('alpha')!
      expect.soft(bot.listSources()).toEqual([{ kind: 'onebot', instances: ['left', 'right'] }])
      expect.soft(await reply!({ text: 'ok', to: 'group:42' })).toMatchObject({ ok: false, reason: 'unknown-target' })
      expect.soft(sent).toEqual([])
      offline = false
      await bot.reconnectSource('onebot', 'right')
      await service.stopSource('onebot', 'right')
      expect(bot.listSources()).toEqual([{ kind: 'onebot', instances: ['left'] }])
      await expect(bot.reconnectSource('onebot', 'right')).rejects.toThrow(/never started/)
      expect(await reply!({ text: 'ok', to: 'group:42' })).toMatchObject({ ok: true })
      expect(sent).toEqual(['left'])
    } finally {
      await service.dispose()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('routes a ticketed Worker to the right connection before dispatch links its session', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-bots-'))
    let dispatch: ToolExecute | undefined
    const { ctx } = makeService({ captureTools: (name, execute) => {
      if (name === 'super110_dispatch') dispatch = execute
    } })
    const thread: ThreadRef = {
      source: 'nearbot', instance: 'right', channel: 'session', channelId: 'chat', replyToMessageId: 'request',
    }
    const service = new Super110(ctx, { stateDir, config: config({
      bots: [{ id: 'alpha' }], listen: ['nearbot:right:session:chat'],
    }) })
    let child: { agent: Agent; owner: Agent } | undefined
    Object.assign(ctx.agents, { get: (id: string) => child?.agent.id === id ? child.agent : undefined })
    const beforeLink = Promise.withResolvers<{ linked: boolean; source?: string }>()
    Object.assign(ctx, {
      subagents: {
        rootOf: (agent: Agent) => {
          if (agent === child?.agent) return child.owner
          throw new Error('not managed')
        },
        startActivation: async ({ childId = 'spawned-worker', parent }: { childId?: string; parent: Agent }) => {
          const agent = { id: childId, session: { id: childId } } as Agent
          child = { agent, owner: parent }
          beforeLink.resolve({
            linked: service.botOfWorker(childId) !== undefined,
            source: service.sourceForSession(childId, 'nearbot')?.instance,
          })
          return {
            childId,
            result: Promise.resolve({ stopReason: 'completed', output: [] }),
            dispose: async () => { child = undefined },
          }
        },
        interrupt() {},
      },
    })
    try {
      service.registerSource({ kind: 'nearbot', create: (instance) => ({ ...sourceOf(() => {})(instance), kind: 'nearbot' }) })
      await service.start()
      await service.startSource('nearbot', 'left', {}, 'alpha')
      await service.startSource('nearbot', 'right', {}, 'alpha')
      expect(await service.ingest('nearbot', 'right', event({ thread }))).toBe('woken')
      await dispatch!({ goal: 'Prepare release notes' })
      expect(await beforeLink.promise).toEqual({ linked: false, source: 'right' })
    } finally {
      await service.dispose()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('routes a ticketless activation through its live owner without borrowing the resident turn', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-bots-'))
    const { ctx } = makeService()
    const service = new Super110(ctx, { stateDir, config: config({ bots: [{ id: 'alpha' }, { id: 'beta' }] }) })
    let detached: { agent: Agent; owner: Agent } | undefined
    const resume = ctx.agents.resume.bind(ctx.agents)
    Object.assign(ctx.agents, {
      get: (id: string) => detached?.agent.id === id ? detached.agent : undefined,
      resume: async (options: Parameters<typeof resume>[0]) => {
        const handle = await resume(options)
        return { ...handle, agent: Object.create(handle.agent) as Agent }
      },
    })
    const resolved: (string | undefined)[] = []
    Object.assign(ctx, {
      subagents: {
        rootOf: (agent: Agent) => {
          if (agent === detached?.agent) return detached.owner
          throw new Error('not managed')
        },
        startActivation: async ({ parent }: { parent: Agent }) => {
          const agent = { id: 'detached-child', session: { id: 'detached-child' } } as Agent
          detached = { agent, owner: parent }
          expect(service.botOfWorker('detached-child')).toBeUndefined()
          resolved.push(service.sourceForSession('detached-child', 'onebot')?.instance)
          return {
            childId: 'detached-child',
            result: Promise.resolve({ stopReason: 'completed', output: [] }),
            dispose: async () => { detached = undefined },
          }
        },
      },
    })
    try {
      service.registerSource({ kind: 'onebot', create: sourceOf(() => {}) })
      await service.start()
      await service.startSource('onebot', 'left', {}, 'alpha')
      await service.startSource('onebot', 'right', {}, 'beta')
      const beta = service.bots.get('beta')!
      await beta.spawnDetached({ label: 'speculate', task: 'test' })
      expect(resolved).toEqual(['right'])
      expect(service.sourceForSession('detached-child', 'onebot')).toBeUndefined()

      await service.startSource('onebot', 'second', {}, 'beta')
      await service.ingest('onebot', 'right', event())
      expect(service.sourceForSession(beta.session.sessionId, 'onebot')?.instance).toBe('right')
      await beta.spawnDetached({ label: 'speculate', task: 'test' })
      expect(resolved).toEqual(['right', undefined])
    } finally {
      await service.dispose()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('resolves an allowlisted short address through the selected Bot’s source only', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-bots-'))
    const replies: ToolExecute[] = []
    const { ctx } = makeService({ captureTools: (name, execute) => {
      if (name === 'super110_reply') replies.push(execute)
    } })
    const service = new Super110(ctx, { stateDir, config: config({
      bots: [{ id: 'alpha' }, { id: 'beta' }],
      listen: ['onebot:left:group:42', 'onebot:right:group:42'],
    }) })
    try {
      const sent: string[] = []
      service.registerSource({ kind: 'onebot', create: (instance) => sourceOf(() => sent.push(instance))(instance) })
      await service.start()
      await service.startSource('onebot', 'left', {}, 'alpha')
      await service.startSource('onebot', 'right', {}, 'beta')
      expect(await Promise.all(replies.map((reply) => reply({ text: 'ok', to: 'group:42' }))))
        .toMatchObject([{ ok: true }, { ok: true }])
      expect(sent.sort()).toEqual(['left', 'right'])
    } finally {
      await service.dispose()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })

  it('routes simultaneous inputs to their owner and preserves independent sessions on restart', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'super110-bots-'))
    const { ctx } = makeService()
    const settings = config({ bots: [
      { id: 'alpha' },
      { id: 'beta', permissions: { policy: { 'chat.wake': 'owner' } } },
    ] })
    const service = new Super110(ctx, { stateDir, config: settings })
    try {
      const alpha = service.bots.get('alpha')!
      const beta = service.bots.get('beta')!
      const alphaTriggers: ThreadRef[] = []
      const betaTriggers: ThreadRef[] = []
      alpha.observe((trigger) => alphaTriggers.push(trigger.thread))
      beta.observe((trigger) => betaTriggers.push(trigger.thread))
      service.registerSource({ kind: 'onebot', create: sourceOf(() => {}) })
      await service.start()
      await service.startSource('onebot', 'left', {}, 'alpha')
      await service.startSource('onebot', 'right', {}, 'beta')
      const outcomes = await Promise.all([
        service.ingest('onebot', 'left', event({ thread: { ...group, botId: 'beta' } })),
        service.ingest('onebot', 'right', event({ thread: { ...group, botId: 'alpha' } })),
      ])
      expect(outcomes).toEqual(['woken', 'dropped-not-authorized'])
      expect(alphaTriggers).toEqual([{ ...group, instance: 'left', botId: 'alpha' }])
      expect(betaTriggers).toEqual([{ ...group, instance: 'right', botId: 'beta' }])
      await expect(alpha.deliver({ ...alphaTriggers[0]!, botId: 'beta' }, { text: 'no' })).rejects.toThrow(/another Bot/)
      await expect(alpha.deliver(alphaTriggers[0]!, { text: 'yes' })).resolves.toMatchObject({ thread: alphaTriggers[0] })
      expect(alpha.stateDir).toBe(join(stateDir, 'bots', 'alpha'))
      expect(beta.stateDir).toBe(join(stateDir, 'bots', 'beta'))
      expect(beta.session.sessionId).toBe('super110-bot-beta')
      const { sessionId } = await alpha.resetSession()
      expect(sessionId).toMatch(/^super110-bot-alpha--reset-/)
      await service.dispose()

      const restarted = new Super110(makeService().ctx, { stateDir, config: settings })
      try {
        await restarted.start()
        expect(restarted.bots.get('alpha')?.session.sessionId).toBe(sessionId)
        expect(restarted.bots.get('beta')?.session.sessionId).toBe('super110-bot-beta')
        const gamma = await restarted.bots.create({ id: 'gamma' })
        expect(gamma.session.sessionId).toBe('super110-bot-gamma')
        const replacement = await restarted.bots.configure('gamma', { persona: 'Support' })
        expect(replacement).not.toBe(gamma)
        expect(replacement.session.sessionId).toBe(gamma.session.sessionId)
        let stopped = 0
        restarted.registerSource({ kind: 'onebot', create: (instance) => ({
          ...sourceOf(() => {})(instance), stop: async () => { stopped += 1 },
        }) })
        await restarted.startSource('onebot', 'dynamic', {}, 'gamma')
        await expect(restarted.bots.remove('gamma')).resolves.toBe(true)
        expect(stopped).toBe(1)
        expect(() => restarted.ingest('onebot', 'dynamic', event())).toThrow('no active Bot binding')
        await restarted.stopSource('onebot', 'dynamic')
        await restarted.startSource('onebot', 'dynamic', {}, 'alpha')
        expect(restarted.bots.get('alpha')?.sourceForResident('onebot')?.instance).toBe('dynamic')
        expect(restarted.bots.list()).toEqual(['alpha', 'beta'])
      } finally {
        await restarted.dispose()
      }
    } finally {
      await service.dispose()
      rmSync(stateDir, { recursive: true, force: true })
    }
  })
})

describe('Super110 routing', () => {
  it('reports registered source kinds after a real registration', () => {
    const { service } = makeService()
    service.registerSource({ kind: 'onebot', create: sourceOf(() => {}) })
    expect(service.listSources()).toEqual([{ kind: 'onebot', instances: [] }])
  })

  it('routes a reply through the running source instance instead of back into the router', async () => {
    const { service } = makeService()
    const delivered: string[] = []
    let started = false
    service.registerSource({ kind: 'onebot', create: sourceOf((text) => delivered.push(text), () => { started = true }) })
    await service.startSource('onebot', 'default', {})
    expect(started).toBe(true)
    const receipt = await service.deliver(group, { text: '在' })
    expect(receipt.messageId).toBe('m-1')
    expect(delivered).toEqual(['在'])
    expect(service.listSources()).toEqual([{ kind: 'onebot', instances: ['default'] }])
  })

  it('restarts one instance from the config it was given, without touching the others', async () => {
    const { service } = makeService()
    const configs: unknown[] = []
    let starts = 0
    let stops = 0
    service.registerSource({
      kind: 'onebot',
      create: (_instance, config) => {
        configs.push(config)
        return {
          kind: 'onebot',
          instance: 'default',
          start: async () => {
            starts += 1
          },
          stop: async () => {
            stops += 1
          },
          deliver: async (thread: ThreadRef) => ({ thread, messageId: 'm-' + String(starts) }),
        } as Source
      },
    })
    await service.startSource('onebot', 'default', { endpoint: 'ws://a' })
    await service.reconnectSource('onebot', 'default')
    expect(starts).toBe(2)
    expect(stops).toBe(1)
    // The config is replayed, not re-read: a reconnect must not need the caller
    // to remember what it passed the first time.
    expect(configs).toEqual([{ endpoint: 'ws://a' }, { endpoint: 'ws://a' }])
    expect(service.listSources()).toEqual([{ kind: 'onebot', instances: ['default'] }])
  })

  it('refuses to reconnect an instance this process was never told how to start', async () => {
    const { service } = makeService()
    service.registerSource({ kind: 'onebot', create: sourceOf(() => {}) })
    await expect(service.reconnectSource('onebot', 'default')).rejects.toThrow(/never started/)
  })

  it('unbinds the route on stop, so a reply afterwards fails loudly instead of vanishing', async () => {
    const { service } = makeService()
    service.registerSource({ kind: 'onebot', create: sourceOf(() => {}) })
    await service.startSource('onebot', 'default', {})
    await service.stopSource('onebot', 'default')
    await expect(service.deliver(group, { text: '在' })).rejects.toThrow(/no live source/)
  })

  it('releases the route when start() rejects, so a failed source cannot answer', async () => {
    const { service } = makeService()
    service.registerSource({
      kind: 'onebot',
      create: (instance) => ({
        kind: 'onebot',
        instance,
        start: async () => {
          throw new Error('connect failed')
        },
        stop: async () => {},
        deliver: async (thread: ThreadRef) => ({ thread }),
      }),
    })
    await expect(service.startSource('onebot', 'default', {})).rejects.toThrow(/connect failed/)
    await expect(service.deliver(group, { text: '在' })).rejects.toThrow(/no live source/)
  })
})

describe('Super110 listening boundary', () => {
  it('reports the boundary straight out of config, the one place it is stored', async () => {
    const h = makeService({ storage: true })
    await h.service.start()
    expect(h.service.groupPolicy().listen).toEqual(['20001', '10001'])
  })

  it('does not admit a conversation config never listed', async () => {
    const h = makeService({ config: { listen: [] } })
    await h.service.start()
    expect(await h.service.ingest('onebot', 'default', event())).toBe('dropped-not-listening')
    expect(h.record.followups).toHaveLength(0)
  })
})
