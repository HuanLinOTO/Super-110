import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/index.ts'
import type { ThreadRef } from '../src/domain/model.ts'
import { Orchestrator } from '../src/service.ts'
import type { InboundEvent } from '../src/source/contract.ts'
import type { Listening } from '../src/domain/store.ts'

const group: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' }

function config(overrides: Partial<Config> = {}): Config {
  return {
    stateDir: '',
    maxWorkers: 3,
    heartbeatTimeoutMs: 60_000,
    workerTurnTimeoutMs: 600_000,
    backgroundJobLimitMs: 1_800_000,
    superTurnTimeoutMs: 900_000,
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

interface Recorder {
  followups: { content: unknown; source: unknown }[]
  cancels: { cause: unknown; options: unknown }[]
  tools: string[]
  status: 'idle' | 'running'
}

function makeService(
  options: { config?: Partial<Config>; status?: 'idle' | 'running'; storage?: { listen?: Listening | null } } = {},
) {
  const record: Recorder = { followups: [], cancels: [], tools: [], status: options.status ?? 'idle' }
  /** One cell standing in for the durable global the listening boundary lives in. */
  const listen: { value: Listening | null } = { value: options.storage?.listen ?? null }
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
  const domains: Record<string, unknown> = {}
  for (const name of ['super110_ticket', 'super110_group', 'super110_listen']) {
    domains[name] = {
      name,
      global: {
        get: () =>
          name === 'super110_listen'
            ? (listen.value === null
                ? { configured: false, allowGroups: [], allowPrivate: [] }
                : { configured: true, ...listen.value })
            : {},
        set: async (value: { configured: boolean; allowGroups: string[]; allowPrivate: string[] }) => {
          listen.value = value.configured ? { allowGroups: value.allowGroups, allowPrivate: value.allowPrivate } : null
        },
      },
      table: () => table,
      close: async () => {},
    }
  }
  const agent = {
    get status() {
      return record.status
    },
    session: { id: 'super110-super' },
    followup: (message: { content: unknown; source: unknown }) => {
      record.followups.push(message)
    },
    cancel: (cause: unknown, cancelOptions: unknown) => {
      record.cancels.push({ cause, options: cancelOptions })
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
    tools: {
      register: (definition: { name: string }) => {
        record.tools.push(definition.name)
        return () => {}
      },
    },
    ...(options.storage === undefined
      ? {}
      : { get: (name: string) => (name === 'storageDomain' ? { open: async (spec: { name: string }) => domains[spec.name] } : undefined) }),
  } as unknown as Context

  const service = new Orchestrator({ ctx, config: config(options.config), stateDir: '/tmp/super110' })
  return { service, record, listen }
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
    expect(content[0]?.text).toContain('channel_id="747348481"')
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
      ['super110_cancel', 'super110_dispatch', 'super110_reply', 'super110_retry', 'super110_status', 'super110_wait'].sort(),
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
  it('remembers a boundary changed at runtime, because reverting it on restart would silently readmit conversations', async () => {
    const first = makeService({ storage: {} })
    await first.service.start()
    const after = await first.service.setGroupPolicy({ allowGroups: ['111'], allowPrivate: ['222', '333'] })
    expect(after.allowGroups).toEqual(['111'])
    expect(first.listen.value).toEqual({ allowGroups: ['111'], allowPrivate: ['222', '333'] })

    // A restart is a fresh Orchestrator over the same store: the seed config
    // must lose to what the operator set, or the change was never real.
    const second = makeService({ storage: { listen: first.listen.value } })
    await second.service.start()
    expect(second.service.groupPolicy().allowGroups).toEqual(['111'])
    expect(second.service.groupPolicy().allowPrivate).toEqual(['222', '333'])
  })

  it('keeps the deployment seed when nobody ever stored a boundary', async () => {
    const h = makeService({ storage: {} })
    await h.service.start()
    expect(h.service.groupPolicy().allowGroups).toEqual(['747348481'])
    expect(h.service.groupPolicy().allowPrivate).toEqual(['3509949348'])
  })

  it('lets a stored boundary narrow admission, so a group dropped in the panel stops waking the model', async () => {
    const h = makeService({ storage: { listen: { allowGroups: [], allowPrivate: [] } } })
    await h.service.start()
    expect(await h.service.ingest('onebot', 'default', event())).toBe('dropped-not-listening')
    expect(h.record.followups).toHaveLength(0)
  })
})
