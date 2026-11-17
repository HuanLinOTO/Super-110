import { mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/index.ts'
import type { ThreadRef } from '../src/domain/model.ts'
import type { HistoryEntry, InboundEvent, SourceFactory } from '../src/source/contract.ts'
import { Orchestrator } from '../src/service.ts'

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
    listen: ['100', '900'],
  }
}

const group: ThreadRef = { source: 'mem', instance: 'default', channel: 'group', channelId: '100', channelName: '甲群' }

const quoted: HistoryEntry = {
  id: '4242',
  at: 1_700_000_000_000,
  sender: { id: '3509949348', name: '多玩幻灵qwq' },
  text: 'lumiya-extra-billing-20261108.csv',
  attachments: [],
}

/** A one-pixel PNG, enough for the landing step to recognize the bytes. */
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

/** The same quoted message, with a screenshot in it. */
const quotedPicture: HistoryEntry = {
  ...quoted,
  text: '[图片]',
  attachments: [{ kind: 'image', url: 'https://cdn.example/a.png', name: 'a.png' }],
}

/** One read-capable source whose `message` behaves as the case needs. */
function harness(
  read: 'quote' | 'absent' | 'throws' = 'quote',
  options: { quoted?: HistoryEntry; stateDir?: string } = {},
) {
  const quotedEntry = options.quoted ?? quoted
  const prompts: string[] = []
  const agent = {
    status: 'idle' as 'idle' | 'running',
    session: { id: 'super110-super', header: { createdAt: 0 } },
    followup: (message: { content: readonly { type: string; text?: string }[] }) => {
      prompts.push(message.content.map((block) => block.text ?? '').join(''))
    },
    cancel: () => {},
  }
  const ctx = {
    workspaceRegistry: { create: async (path: string) => ({ path, attachSession: async () => {}, detachSession: async () => {} }) },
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
    systemPrompt: { getSectionOrder: () => 0, getContextOrder: () => 0, section: () => {}, context: () => () => {} },
    tools: { register: () => () => {}, restrict: () => () => {} },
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
      deliver: async (thread) => ({ thread }),
      ...(read === 'absent'
        ? {}
        : {
            message: async (_thread: ThreadRef, _messageId: string): Promise<HistoryEntry | undefined> => {
              if (read === 'throws') throw new Error('platform said no')
              return quotedEntry
            },
          }),
    }),
  }

  const service = new Orchestrator({ ctx, config: config(), stateDir: options.stateDir ?? '/tmp/super110' })
  return { service, prompts, source }
}

function event(overrides: Partial<InboundEvent> = {}): InboundEvent {
  return {
    eventId: 'm-1',
    thread: group,
    sender: { id: '262444672', name: '灵灵灵' },
    text: '@3509949348 @2690838570 这个',
    attachments: [],
    addressed: true,
    origin: 'person',
    replyTo: '4242',
    ...overrides,
  }
}

async function ready(
  read: 'quote' | 'absent' | 'throws' = 'quote',
  options: { quoted?: HistoryEntry; stateDir?: string } = {},
) {
  const h = harness(read, options)
  await h.service.start()
  h.service.registerSource(h.source)
  await h.service.startSource('mem', 'default', {}, h.source)
  return h
}

describe('a quoted message', () => {
  it('arrives next to the words that quoted it', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event())
    expect(h.prompts).toHaveLength(1)
    // Without this the model reads "这个" with nothing attached, which is how
    // it ended up asking a person what their own message meant.
    expect(h.prompts[0]).toContain('lumiya-extra-billing-20261108.csv')
    expect(h.prompts[0]).toContain('多玩幻灵qwq(3509949348)')
  })

  it('is reported as unreadable when the source cannot read history', async () => {
    const h = await ready('absent')
    await h.service.ingest('mem', 'default', event())
    // "a quote I cannot see" is a different fact from "no quote at all", and
    // only one of them tells the model to ask instead of guess.
    expect(h.prompts[0]).toContain('引用了一条我读不到的消息')
  })

  it('still reaches the model when the lookup throws', async () => {
    const h = await ready('throws')
    expect(await h.service.ingest('mem', 'default', event())).toBe('woken')
    expect(h.prompts).toHaveLength(1)
    expect(h.prompts[0]).toContain('这个')
    expect(h.prompts[0]).toContain('引用了一条我读不到的消息')
  })

  it('lands a quoted picture, so 「你去看看怎么个事」 comes with something to look at', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'super110-quote-'))
    vi.stubGlobal('fetch', async () => new Response(PNG))
    try {
      const h = await ready('quote', { quoted: quotedPicture, stateDir: dir })
      await h.service.ingest('mem', 'default', event())
      const prompt = h.prompts[0] ?? ''
      const tag = prompt.match(/<image path="([^"]+)" name="a\.png"\/>/)
      // A quote that carries only 「[图片]」 is a bot pretending not to see; the
      // path inside the quote is what makes the screenshot answerable.
      expect(tag).not.toBeNull()
      expect(prompt.indexOf('<image path=')).toBeLessThan(prompt.indexOf('</msg>'))
      // The world, not the sentence: the bytes are on disk where the prompt says.
      expect(new Uint8Array(await readFile(tag?.[1] ?? ''))).toEqual(PNG)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('costs nothing when the message does not quote anything', async () => {
    const h = await ready()
    await h.service.ingest('mem', 'default', event({ replyTo: undefined }))
    expect(h.prompts[0]).not.toContain('引用')
  })
})
