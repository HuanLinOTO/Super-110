import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/index.ts'
import type { ThreadRef, Ticket } from '../src/domain/model.ts'
import type { InboundEvent } from '../src/source/contract.ts'
import { Orchestrator, SUPERVISOR_DENY, resolveSendTargets } from '../src/service.ts'

const group: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' }

function config(overrides: Partial<Config> = {}): Config {
  return {
    stateDir: '',
    maxWorkers: 3,
    heartbeatTimeoutMs: 60_000,
    workerTurnTimeoutMs: 600_000,
    backgroundJobLimitMs: 1_800_000,
    superTurnTimeoutMs: 900_000,
    watchdogIntervalMs: 5000,
    maxToolRounds: 20,
    longDocMinChars: 200,
    md2imgMaxMarkdownChars: 8_000,
    replyMaxChars: 60,
    maxOutputTokens: 32_768,
    llmProvider: 'super110-gateway',
    llmModel: 'GLM5.2N',
    superReasoningEffort: 'off',
    workerReasoningEffort: 'high',
    permissionPreset: 'workspace-write',
    workerAgentPreset: 'super110-worker',
    owners: [],
    adminOnlyGroups: [],
    sendTargets: [],
    persona: '',
    allowGroups: ['747348481'],
    allowPrivate: ['3509949348'],
    ...overrides,
  }
}

interface Harness {
  readonly service: Orchestrator
  readonly record: {
    followups: unknown[]
    tools: string[]
    restricts: { deny?: string[] }[]
    activations: number
    status: 'idle' | 'running'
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
}

function ticket(overrides: Partial<Ticket> = {}): Ticket {
  return {
    id: 'tk-1',
    revision: 1,
    goal: '把白屏的原因查清楚',
    status: 'open',
    priority: 'normal',
    budget: { maxTurns: 30, wallMs: 600_000 },
    threads: [{ key: 'onebot/default/group:747348481', thread: group }],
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
  const record: Harness['record'] = { followups: [], tools: [], restricts: [], activations: 0, status: 'idle' }
  const stored = new Map<string, Ticket>((options.tickets ?? []).map((entry) => [entry.id, entry]))
  const known = new Set(options.toolNames ?? ['bash', 'write', 'read', 'glob', 'pwsh'])
  const agent = {
    get status() {
      return record.status
    },
    session: { id: 'super110-super' },
    followup: (message: unknown) => {
      record.followups.push(message)
    },
    cancel: () => {},
  }

  const tools = {
    register: (definition: { name: string }) => {
      record.tools.push(definition.name)
      return () => {}
    },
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

  const domains: Record<string, unknown> = {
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
          result: Promise.resolve({ stopReason: 'completed', output: [{ type: 'text', text: '查清楚了' }] }),
          dispose: async () => {},
        }
      },
      sendMessage: async () => {},
      interrupt: () => {},
    },
    get: (name: string) =>
      name === 'storageDomain' && options.withStorage !== false
        ? { open: async (spec: { name: string }) => domains[spec.name] }
        : undefined,
  } as unknown as Context

  const service = new Orchestrator({ ctx, config: config(options.config), stateDir: '/tmp/super110' })
  return { service, record, stored }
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

describe('Super ability boundary', () => {
  it('denies the work tools the deployment actually has', async () => {
    const h = harness({ toolNames: ['bash', 'write', 'read', 'glob'] })
    await h.service.start()
    const denied = h.record.restricts.flatMap((entry) => entry.deny ?? [])
    expect(denied).toContain('bash')
    expect(denied).toContain('write')
    expect(denied).not.toContain('pwsh')
    expect(denied).not.toContain('read')
  })

  it('starts even when the registry has no restrict(), rather than refusing to run', async () => {
    const h = harness({ withRestrict: false })
    await expect(h.service.start()).resolves.toBeUndefined()
    expect(h.record.tools.length).toBeGreaterThan(0)
  })

  it('leaves the read-shaped tools Super needs alone', () => {
    expect(SUPERVISOR_DENY).not.toContain('read')
    expect(SUPERVISOR_DENY).not.toContain('glob')
    expect(SUPERVISOR_DENY).not.toContain('job_output')
    expect(SUPERVISOR_DENY).not.toContain('ask_user_question')
  })
})

describe('admin-only groups', () => {
  it('drops a member who is neither admin nor owner', async () => {
    const h = harness({ config: { adminOnlyGroups: ['747348481'] } })
    expect(await h.service.ingest('onebot', 'default', event())).toBe('dropped-not-authorized')
    expect(h.record.followups).toHaveLength(0)
  })

  it('lets a group admin through', async () => {
    const h = harness({ config: { adminOnlyGroups: ['747348481'] } })
    const sender = { id: '1', name: '管理员', roles: ['admin'] }
    expect(await h.service.ingest('onebot', 'default', event({ sender }))).toBe('woken')
  })

  it('lets an owner through without a group role', async () => {
    const h = harness({ config: { adminOnlyGroups: ['747348481'], owners: ['3509949348'] } })
    const sender = { id: '3509949348', name: '主人' }
    expect(await h.service.ingest('onebot', 'default', event({ sender }))).toBe('woken')
  })

  it('lets a capability override raise the bar where no group rule exists', async () => {
    const h = harness({ config: { permissionPolicy: { 'chat.wake': 'admin' } } })
    expect(await h.service.ingest('onebot', 'default', event())).toBe('dropped-not-authorized')
    const sender = { id: '1', name: '管理员', roles: ['admin'] }
    expect(await h.service.ingest('onebot', 'default', event({ sender, eventId: 'msg-2' }))).toBe('woken')
  })

  it('lets a configured admin speak without a platform role', async () => {
    const h = harness({ config: { adminOnlyGroups: ['747348481'], admins: ['10001'] } })
    expect(await h.service.ingest('onebot', 'default', event())).toBe('woken')
  })
})

describe('outbound target boundary', () => {
  it('falls back to the listening lists when nothing explicit is set', () => {
    const targets = resolveSendTargets(config())
    expect(targets).toContain('group:747348481')
    expect(targets).toContain('private:3509949348')
  })

  it('lets an explicit list win over the listening lists', () => {
    expect(resolveSendTargets(config({ sendTargets: ['group:111'] }))).toEqual(['group:111'])
  })

  it('refuses a reply outside the list and names what is allowed', async () => {
    const h = harness({ config: { sendTargets: ['group:111'] } })
    await h.service.ingest('onebot', 'default', event())
    const preview = h.service.previewOutbound({ text: '好' })
    expect(preview.ok).toBe(false)
    expect(preview.kind).toBe('target-denied')
    expect(preview.message).toContain('group:111')
  })

  it('allows a reply to the thread it was told about', async () => {
    const h = harness({ config: { sendTargets: ['group:747348481'] } })
    await h.service.ingest('onebot', 'default', event())
    expect(h.service.previewOutbound({ text: '好' }).ok).toBe(true)
  })

  it('has nothing to preview before anyone speaks', () => {
    expect(harness().service.previewOutbound({ text: '好' }).kind).toBe('no-thread')
  })
})

describe('startup recovery', () => {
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
    expect(views[0]?.threads[0]?.channelId).toBe('747348481')
    expect(typeof views[0]?.stage).toBe('string')
  })

  it('remembers the pictures on the message being answered', async () => {
    const h = harness()
    await h.service.ingest('onebot', 'default', event({ attachments: [{ kind: 'image', path: '/tmp/a.png' }] }))
    expect(h.service.currentAttachments()).toEqual(['/tmp/a.png'])
  })

  it('shows the policy it is running with', () => {
    const policy = harness().service.groupPolicy()
    expect(policy.allowGroups).toEqual(['747348481'])
    expect(policy.adminOnlyGroups).toEqual([])
    expect(policy.owners).toEqual([])
  })

  it('reports an unknown ticket instead of inventing one', () => {
    expect(harness().service.getTicket('tk-404')).toBeUndefined()
  })

  it('accepts a tool registration and hands back a disposer', () => {
    const h = harness()
    const dispose = h.service.registerTool(() => {})
    expect(typeof dispose).toBe('function')
    expect(() => dispose()).not.toThrow()
  })
})
