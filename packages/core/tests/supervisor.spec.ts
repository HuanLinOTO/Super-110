import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/index.ts'
import { replyAddress, threadKey, type ThreadRef, type Ticket, type Trigger } from '../src/domain/model.ts'
import type { InboundEvent, Source } from '../src/source/contract.ts'
import { Orchestrator } from '../src/service.ts'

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
    watchdogIntervalMs: 5000,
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

interface Harness {
  readonly service: Orchestrator
  readonly record: {
    followups: unknown[]
    tools: string[]
    toolCalls: Map<string, (args: Record<string, unknown>) => Promise<unknown>>
    restricts: { deny?: string[] }[]
    activations: number
    status: 'idle' | 'running'
    /** Messages handed to a running worker, in order. */
    fanouts: { sessionId: string; text: string }[]
  }
  readonly stored: Map<string, Ticket>
}

interface HarnessOptions {
  readonly config?: Partial<Config>
  readonly tickets?: Ticket[]
  readonly groupPolicy?: Record<string, { adminOnly: boolean }>
  /** Tools the fake registry knows about; restricting anything else must fail. */
  readonly toolNames?: string[]
  readonly withStorage?: boolean
  readonly withRestrict?: boolean
  /** Keep the worker running forever, so a test can talk to a live one. */
  readonly workerPending?: boolean
  /** Mount the session log reader; false is a deployment that cannot answer. */
  readonly withSessionQuery?: boolean
  readonly workerSendError?: Error
}

function ticket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: 'tk-1',
    revision: 1,
    goal: '把白屏的原因查清楚',
    status: 'open',
    priority: 'normal',
    budget: { maxTurns: 30, wallMs: 600_000 },
    threads: [{ key: 'onebot/default/group:20001', thread: group }],
    originTriggerId: 'onebot/default/msg-1',
    reports: [],
    plan: '查清楚白屏原因',
    heartbeatAt: 1,
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  }
}

function harness(options: HarnessOptions = {}): Harness {
  const record: Harness['record'] = {
    followups: [],
    tools: [],
    toolCalls: new Map(),
    restricts: [],
    activations: 0,
    status: 'idle',
    fanouts: [],
  }
  const stored = new Map<string, Ticket>((options.tickets ?? []).map((entry) => [entry.id, entry]))
  const known = new Set(options.toolNames ?? ['bash', 'write', 'read', 'glob', 'pwsh'])
  const agent = {
    get status() {
      return record.status
    },
    session: { id: 'super110-super', header: { createdAt: 0 } },
    followup: (message: unknown) => {
      record.followups.push(message)
    },
    cancel: () => {},
  }

  const tools = {
    register: (definition: { name: string; execute: (args: Record<string, unknown>) => Promise<unknown> }) => {
      record.tools.push(definition.name)
      record.toolCalls.set(definition.name, definition.execute)
      return () => {}
    },
    // The global view: what a restriction is allowed to name.
    getAll: () => [...known].map((name) => ({ name })),
    ...(options.withRestrict === false
      ? {}
      : {
          restrict: (filter: { deny?: string[] }) => {
            const names = filter.deny ?? []
            const unknown = names.filter((name) => !known.has(name))
            if (unknown.length > 0) throw new Error('unknown global tool ' + unknown.join(', '))
            record.restricts.push(filter)
            return () => {}
          },
        }),
  }

  const table = {
    get: (key: string) => stored.get(key),
    entries: () => stored.entries(),
    keys: () => stored.keys(),
    get size() {
      return stored.size
    },
    put: async (key: string, value: Ticket) => {
      stored.set(key, value)
    },
    delete: async () => true,
    deleteMany: async () => 0,
    update: async () => {
      throw new Error('unused')
    },
  }

  // Its own map: a conversation record and a ticket are different shapes, and
  // sharing one store would let a test pass on the wrong table.
  const remembered = new Map<string, { key: string; thread: { channel: string; channelId: string }; at: number }>()
  const seenTable = {
    get: (key: string) => remembered.get(key),
    entries: () => remembered.entries(),
    keys: () => remembered.keys(),
    get size() {
      return remembered.size
    },
    put: async (key: string, value: { key: string; thread: { channel: string; channelId: string }; at: number }) => {
      // The real per-record backend writes each key as a file segment and
      // rejects anything a file name cannot hold. Enforcing it here is what
      // makes this fake able to catch a key the deployment would refuse.
      if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error('per-record key ' + key + ' is not path-safe')
      remembered.set(key, value)
    },
    delete: async () => true,
    deleteMany: async () => 0,
    update: async () => {
      throw new Error('unused')
    },
  }

  const domains: Record<string, unknown> = {
    super110_seen_thread: {
      name: 'super110_seen_thread',
      global: { get: () => undefined, set: async () => {} },
      table: () => seenTable,
      close: async () => {},
    },
    super110_ticket: {
      name: 'super110_ticket',
      global: { get: () => undefined, set: async () => {} },
      table: () => table,
      close: async () => {},
    },
    super110_group: {
      name: 'super110_group',
      global: { get: () => ({ ...(options.groupPolicy ?? {}) }), set: async () => {} },
      table: () => table,
      close: async () => {},
    },
  }

  const ctx = {
    workspaceRegistry: {
      create: async (path: string) => ({ path, attachSession: async () => {}, detachSession: async () => {} }),
    },
    agents: {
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
    tools,
    subagents: {
      startActivation: async () => {
        record.activations += 1
        return {
          childId: 'worker-' + record.activations,
          result: options.workerPending === true
            ? new Promise(() => {})
            : Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '查清楚了' }] }),
          dispose: async () => {},
        }
      },
      sendMessage: async (_parent: unknown, sessionId: string, content: { type: string; text?: string }[]) => {
        if (options.workerSendError !== undefined) throw options.workerSendError
        record.fanouts.push({ sessionId, text: content.map((block) => block.text ?? '').join('') })
      },
      interrupt: () => {},
    },
    get: (name: string) => {
      if (name === 'sessionQuery' && options.withSessionQuery !== false) {
        return {
          listEvents: async () => [{ seq: 1 }, { seq: 2 }],
          readEvent: async () => ({
            events: [
              { type: 'tool/call', data: { name: 'read', arguments: { path: 'src/main.ts' } } },
              { type: 'assistant', data: { text: '入口在 build/serve.ts' } },
            ],
          }),
        }
      }
      return name === 'storageDomain' && options.withStorage !== false
        ? { open: async (spec: { name: string }) => domains[spec.name] }
        : undefined
    },
  } as unknown as Context

  const service = new Orchestrator({ ctx, config: config(options.config), stateDir: '/tmp/super110' })
  return { service, record, stored, remembered }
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

describe('conversation memory', () => {
  it('writes down a conversation it merely overheard, so a later reply can address it', async () => {
    const h = harness()
    await h.service.start()
    // Ambient: nobody addressed the bot, so nothing wakes — but the room is on
    // the listening list, and that is what makes it a place a reply may go.
    await h.service.ingest('onebot', 'default', event({ addressed: false }))
    // dispose() flushes the write chain; the store is written in the background
    // so a heartbeat never blocks the turn that produced it.
    await h.service.dispose()
    const keys = [...h.remembered.values()].map((record) => record.key)
    expect(keys).toContain('onebot/default/group:20001')
  })

  it('does not write down a conversation the deployment kept it out of', async () => {
    const h = harness()
    await h.service.start()
    await h.service.ingest('onebot', 'default', event({
      thread: { source: 'onebot', instance: 'default', channel: 'group', channelId: '999999' },
    }))
    await h.service.dispose()
    expect([...h.remembered.values()]).toEqual([])
  })
})

describe('subscription', () => {
  // The gap: a worker following a group asked for that conversation, and the
  // next message in it went nowhere — the gate called it ambient before the
  // fan-out could see it, so the worker waited for an answer it never received.
  /** A service with one dispatched ticket whose worker is still running. */
  async function working() {
    const h = harness({ workerPending: true })
    await h.service.start()
    await h.service['dispatcher'].dispatch({
      goal: '查清楚白屏原因',
      threads: [{ key: 'onebot/default/group:20001', thread: group }],
      originTriggerId: 'super110/tool',
    })
    return h
  }

  it('hands a follow-up nobody addressed to the bot to the worker following it', async () => {
    const h = await working()
    const outcome = await h.service.ingest('onebot', 'default', event({ addressed: false }))
    expect(outcome).toBe('fanned-out')
    expect(h.record.fanouts).toHaveLength(1)
    expect(h.record.fanouts[0]?.sessionId).toBe('worker-1')
    expect(h.record.fanouts[0]?.text).toContain('这个页面白屏了')
  })

  it('does not wake Super for it, because nobody called the bot', async () => {
    const h = await working()
    await h.service.ingest('onebot', 'default', event({ addressed: false }))
    expect(h.record.followups).toHaveLength(0)
  })

  it('lets Super answer too when the follow-up does address it', async () => {
    const h = await working()
    const outcome = await h.service.ingest('onebot', 'default', event({ addressed: true }))
    // The worker gets it as context and the person still gets an answer.
    expect(outcome).toBe('woken')
    expect(h.record.fanouts).toHaveLength(1)
    expect(h.record.followups).toHaveLength(1)
  })

  it('leaves an ambient message alone when no worker is following the thread', async () => {
    const h = harness()
    const outcome = await h.service.ingest('onebot', 'default', event({ addressed: false }))
    expect(outcome).toBe('dropped-ambient')
    expect(h.record.fanouts).toHaveLength(0)
  })
})

describe('admission follows the source', () => {
  /** A source whose own answer is the only thing that makes a message a summons. */
  function slackish(admits: (trigger: { replyTo?: string }) => boolean) {
    return {
      kind: 'slackish',
      create: (instance: string, _config: unknown): Source => ({
        kind: 'slackish',
        instance,
        start: async () => {},
        stop: async () => {},
        deliver: async (thread: ThreadRef) => ({ thread }),
        admits: (trigger: Trigger) => admits(trigger),
      }),
    }
  }

  it('wakes on a reply the source recognizes, though the platform called it ambient', async () => {
    const h = harness()
    await h.service.start()
    h.service.registerSource(slackish((trigger) => trigger.replyTo === 'mine-1'))
    await h.service.startSource('slackish', 'default', {})
    const outcome = await h.service.ingest('slackish', 'default', {
      ...event({ addressed: false }),
      thread: { source: 'slackish', instance: 'default', channel: 'group', channelId: '20001' },
      replyTo: 'mine-1',
    })
    expect(outcome).toBe('woken')
  })

  it('drops the same reply when the source says nobody is talking to it', async () => {
    const h = harness()
    await h.service.start()
    h.service.registerSource(slackish(() => false))
    await h.service.startSource('slackish', 'default', {})
    const outcome = await h.service.ingest('slackish', 'default', {
      ...event({ addressed: false }),
      thread: { source: 'slackish', instance: 'default', channel: 'group', channelId: '20001' },
      replyTo: 'somebody-else',
    })
    expect(outcome).toBe('dropped-ambient')
  })

  it('keeps the message when a broken answer throws, instead of losing the sentence', async () => {
    const h = harness()
    await h.service.start()
    h.service.registerSource(
      slackish(() => {
        throw new Error('replyTo is not a thing on this platform')
      }),
    )
    await h.service.startSource('slackish', 'default', {})
    const outcome = await h.service.ingest('slackish', 'default', {
      ...event(),
      thread: { source: 'slackish', instance: 'default', channel: 'group', channelId: '20001' },
    })
    expect(outcome).toBe('woken')
  })
})

describe('Super ability boundary', () => {
  it('denies the whole global layer, not a list somebody has to keep in sync', async () => {
    const h = harness({ toolNames: ['bash', 'write', 'read', 'super110_group_files', 'super110_report'] })
    await h.service.start()
    const denied = h.record.restricts.flatMap((entry) => entry.deny ?? [])
    // `read` and `super110_group_files` are the point: neither was ever on a
    // deny list, and both are denied because the set now comes from the
    // registry. A new global tool cannot arrive allowed.
    expect(denied).toEqual(['bash', 'write', 'read', 'super110_group_files', 'super110_report'])
    // The worker's mouth is global, so the router's whitelist boundary must take
    // it away: Super speaks through super110_reply, never as a worker.
    expect(h.record.restricts.at(-1)?.deny).toContain('super110_report')
  })

  it('leaves the PTC transport alone, because restrict refuses to name it', async () => {
    const h = harness({ toolNames: ['bash', 'run_code'] })
    await h.service.start()
    const denied = h.record.restricts.flatMap((entry) => entry.deny ?? [])
    expect(denied).toEqual(['bash'])
  })

  it('keeps a whitelisted global tool, which is how the router keeps its presenter', async () => {
    // md2img answers *as* the router rather than working for it: it turns the
    // reply into the one picture a phone screen can take. It is a global row
    // because that row carries its settings, so without this the whitelist
    // would deny the router the very tool that speaks for it.
    const h = harness({ toolNames: ['bash', 'md2img', 'github'] })
    await h.service.start()
    const denied = h.record.restricts.flatMap((entry) => entry.deny ?? [])
    expect(denied).toEqual(['bash'])
  })

  it('denies drawing to the router, because a picture is work and not a way of speaking', async () => {
    // generate_image is a global row too, so it lands in the deny list by
    // default — and that default is the design: a picture somebody asked for
    // is a piece of work, so it goes to a worker like any other, and the
    // image model's cost and latency stay out of the answering path.
    const h = harness({ toolNames: ['md2img', 'generate_image'] })
    await h.service.start()
    const denied = h.record.restricts.flatMap((entry) => entry.deny ?? [])
    expect(denied).toEqual(['generate_image'])
  })

  it('keeps the impression file, because knowing who you are talking to is answering', async () => {
    // A dossier is not work to delegate: the reply that ignores "她刚被那个项目
    // 折磨完" is the template the router exists to avoid. Registered globally so
    // workers inherit it, whitelisted so the router keeps it.
    const h = harness({ toolNames: ['bash', 'super110_impression'] })
    await h.service.start()
    const denied = h.record.restricts.flatMap((entry) => entry.deny ?? [])
    expect(denied).toEqual(['bash'])
  })

  it('starts even when the registry has no restrict(), rather than refusing to run', async () => {
    const h = harness({ withRestrict: false })
    await expect(h.service.start()).resolves.toBeUndefined()
    expect(h.record.tools.length).toBeGreaterThan(0)
  })
})

describe('admin-only groups', () => {
  it('drops a member who is neither admin nor owner', async () => {
    const h = harness({ config: { adminOnlyGroups: ['20001'] } })
    expect(await h.service.ingest('onebot', 'default', event())).toBe('dropped-not-authorized')
    expect(h.record.followups).toHaveLength(0)
  })

  it('lets a group admin through', async () => {
    const h = harness({ config: { adminOnlyGroups: ['20001'] } })
    const sender = { id: '1', name: '管理员', roles: ['admin'] }
    expect(await h.service.ingest('onebot', 'default', event({ sender }))).toBe('woken')
  })

  it('lets an owner through without a group role', async () => {
    const h = harness({ config: { adminOnlyGroups: ['20001'], owners: ['10001'] } })
    const sender = { id: '10001', name: '主人' }
    expect(await h.service.ingest('onebot', 'default', event({ sender }))).toBe('woken')
  })

  it('lets a capability override raise the bar where no group rule exists', async () => {
    const h = harness({ config: { permissionPolicy: { 'chat.wake': 'admin' } } })
    expect(await h.service.ingest('onebot', 'default', event())).toBe('dropped-not-authorized')
    const sender = { id: '1', name: '管理员', roles: ['admin'] }
    expect(await h.service.ingest('onebot', 'default', event({ sender, eventId: 'msg-2' }))).toBe('woken')
  })

  it('lets a configured admin speak without a platform role', async () => {
    const h = harness({ config: { adminOnlyGroups: ['20001'], admins: ['10001'] } })
    expect(await h.service.ingest('onebot', 'default', event())).toBe('woken')
  })
})

describe('startup recovery', () => {
  it('restores a pending clarification address for replay failure notices and explicit replies', async () => {
    const initial = { ...group, source: 'nearbot', channel: 'session', replyToMessageId: 'request' }
    const answer = { ...initial, replyToMessageId: 'answer' }
    const address = replyAddress(answer)
    const originalTask = '查清楚白屏原因\n\n'
    const h = harness({
      config: { listenMode: 'denylist', listen: [] },
      tickets: [ticket({
        threads: [{ key: threadKey(initial), thread: initial, awaitingFollowup: { kind: 'blocked', text: '要哪种格式？', at: 0 } }],
        workerSessionId: 'previous-worker',
        plan: originalTask + 'Clarification — Q: 要哪种格式？\nA: 用纯文本',
        clarificationDelivery: { thread: answer, planOffset: originalTask.length },
      })],
      workerSendError: new Error('worker temporarily unavailable'),
    })
    const delivered: ThreadRef[] = []
    h.service.registerSource({
      kind: 'nearbot',
      create: (instance) => ({
        kind: 'nearbot',
        instance,
        start: async () => {},
        stop: async () => {},
        deliver: async (thread) => { delivered.push(thread); return { thread } },
      }),
    })
    await h.service.recover()
    await h.service.startSource('nearbot', 'default', {})
    expect(await h.record.toolCalls.get('super110_reply')!({ to: address, text: '暂时没有完成。' })).toMatchObject({ ok: true })
    expect(delivered).toEqual([answer])
    expect(JSON.stringify(h.record.followups)).toContain('reply_to: ' + address)
  })

  it('restores the board and runs the open ticket again', async () => {
    const h = harness({ tickets: [ticket()] })
    expect(await h.service.recover()).toBe(1)
    expect(h.record.activations).toBe(1)
    expect(h.service.getTicket('tk-1')?.goal).toBe('把白屏的原因查清楚')
  })

  it('leaves an ended ticket alone', async () => {
    const h = harness({ tickets: [ticket({ status: 'ended', ended: { at: 2, by: 'person', reason: 'done' } })] })
    expect(await h.service.recover()).toBe(0)
    expect(h.record.activations).toBe(0)
  })

  it('persists a mutation made after recovery', async () => {
    const h = harness({ tickets: [ticket()] })
    await h.service.recover()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(h.stored.get('tk-1')?.revision).toBeGreaterThan(1)
  })
})

describe('service surface', () => {
  it('projects a ticket with its stage and its thread', async () => {
    const h = harness({ tickets: [ticket()] })
    await h.service.recover()
    const views = h.service.listTickets()
    expect(views).toHaveLength(1)
    expect(views[0]?.threads[0]?.channel).toBe('group')
    expect(views[0]?.threads[0]?.channelId).toBe('20001')
    expect(typeof views[0]?.stage).toBe('string')
  })

  it('remembers the pictures on the message being answered', async () => {
    const h = harness()
    await h.service.ingest('onebot', 'default', event({ attachments: [{ kind: 'image', path: '/tmp/a.png' }] }))
    expect(h.service.currentAttachments()).toEqual(['/tmp/a.png'])
  })

  it('shows the policy it is running with', () => {
    const policy = harness().service.groupPolicy()
    expect(policy.listen).toEqual(['20001', '10001'])
    expect(policy.adminOnlyGroups).toEqual([])
    expect(policy.owners).toEqual([])
  })

  it('reports an unknown ticket instead of inventing one', () => {
    expect(harness().service.getTicket('tk-404')).toBeUndefined()
  })

})

describe('reportFromWorker', () => {
  /** A service with one dispatched ticket whose worker is still running. */
  async function working() {
    const h = harness({ workerPending: true })
    await h.service.start()
    await h.service['dispatcher'].dispatch({
      goal: '查清楚白屏原因',
      threads: [{ key: 'onebot/default/group:20001', thread: group }],
      originTriggerId: 'super110/tool',
    })
    return h
  }

  it('files progress on the ticket and still wakes Super', async () => {
    const h = await working()
    const before = h.record.followups.length
    const outcome = h.service.reportFromWorker({ sessionId: 'worker-1', text: '读完了三个文件', milestone: 'progress' })
    expect(outcome).toEqual({ ok: true, ticketId: 'tk-1', kind: 'progress' })
    expect(h.service.listTicketReports('tk-1').at(-1)).toMatchObject({ kind: 'progress', text: '读完了三个文件' })
    // A worker that says something to nobody is a worker talking to itself.
    expect(h.record.followups).toHaveLength(before + 1)
  })

  it('wakes Super when the worker says it is waiting', async () => {
    const h = await working()
    const before = h.record.followups.length
    const outcome = h.service.reportFromWorker({ sessionId: 'worker-1', text: '要删库还是重建', milestone: 'decision' })
    expect(outcome).toEqual({ ok: true, ticketId: 'tk-1', kind: 'blocked' })
    expect(h.service.listTicketReports('tk-1').at(-1)?.kind).toBe('blocked')
    expect(h.record.followups).toHaveLength(before + 1)
  })

  it('files an opened PR as a milestone the worker keeps working past', async () => {
    const h = await working()
    const before = h.record.followups.length
    const outcome = h.service.reportFromWorker({ sessionId: 'worker-1', text: 'https://github.com/o/r/pull/9', milestone: 'pr_opened' })
    expect(outcome).toEqual({ ok: true, ticketId: 'tk-1', kind: 'progress' })
    expect(h.service.listTicketReports('tk-1').at(-1)).toMatchObject({ kind: 'progress', milestone: 'pr_opened' })
    expect(h.record.followups).toHaveLength(before + 1)
    expect(JSON.stringify(h.record.followups.at(-1))).toContain('开了 PR')
  })

  it('ignores a session that is nobody worker', async () => {
    const h = await working()
    expect(h.service.reportFromWorker({ sessionId: 'ghost', text: 'hi', milestone: 'decision' })).toEqual({
      ok: false,
      reason: 'no-ticket',
    })
  })
})

describe('peekWorker', () => {
  it("describes the last few session events of the worker", async () => {
    const h = harness({ workerPending: true })
    await h.service.start()
    await h.service['dispatcher'].dispatch({
      goal: '查清楚白屏原因',
      threads: [{ key: 'onebot/default/group:20001', thread: group }],
      originTriggerId: 'super110/tool',
    })
    const view = await h.service.peekWorker('tk-1', 2)
    expect(view?.recent).toHaveLength(2)
    expect(view?.recent.at(-1)).toContain('build/serve.ts')
    expect(view?.running).toBe(true)
  })

  it("says nothing rather than guessing when the log cannot be read", async () => {
    const h = harness({ workerPending: true, withSessionQuery: false })
    await h.service.start()
    await h.service['dispatcher'].dispatch({
      goal: '查清楚白屏原因',
      threads: [{ key: 'onebot/default/group:20001', thread: group }],
      originTriggerId: 'super110/tool',
    })
    const view = await h.service.peekWorker('tk-1')
    expect(view?.recent).toEqual([])
  })
})
