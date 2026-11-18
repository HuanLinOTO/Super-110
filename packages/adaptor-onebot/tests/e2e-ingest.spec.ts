import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Orchestrator } from '@super110/core'
import type { Config } from '@super110/core'
import { OneBotSource } from '../src/source.ts'
import { MockOneBot } from '../src/testing/mock-onebot.ts'

/**
 * The chain no unit test covers: a real OneBot event, through the real source's
 * normalizer, into the real orchestrator's admission gate, landing as a follow-up
 * on the resident session with the conversation context attached.
 *
 * Only the socket and the cordis services are stand-ins; every decision in
 * between is the production code path. The socket is the shipped
 * {@link MockOneBot}, which speaks the real JSON envelopes.
 */

const SELF = '2690838570'
const GROUP = 747348481
const OWNER = 3509949348

function config(): Config {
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
    md2imgMaxMarkdownChars: 8_000,
    maxOutputTokens: 32_768,
    llmProvider: 'newapi',
    llmModel: 'GLM5.2N',
    superReasoningEffort: 'off',
    workerReasoningEffort: 'high',
    permissionPreset: 'workspace-write',
    workerAgentPreset: 'super110-worker',
    owners: [String(OWNER)],
    listen: [String(GROUP), String(OWNER)],
  }
}

function harness(status: 'idle' | 'running' = 'idle') {
  const followups: string[] = []
  const cancels: unknown[] = []
  const agent = {
    get status() {
      return status
    },
    session: { header: { createdAt: 0 } },
    followup: (message: { content: { text: string }[] }) => {
      followups.push(message.content.map((block) => block.text).join(''))
    },
    cancel: (cause: unknown) => {
      cancels.push(cause)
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
    tools: { register: () => () => {} },
    subagents: {
      startActivation: async () => ({
        childId: 'worker-1',
        result: Promise.resolve({ stopReason: 'completed', output: '' }),
        dispose: async () => {},
      }),
    },
  } as unknown as Context

  const orchestrator = new Orchestrator({ ctx, config: config(), stateDir: '/tmp/super110-e2e' })
  const mock = new MockOneBot({ selfId: SELF, groupNames: { [String(GROUP)]: 'sharepoint' } })

  const source = new OneBotSource(
    {
      instance: 'default',
      endpoint: 'ws://mock',
      token: 't',
      selfId: SELF,
      reconnectDelayMs: 60_000,
      requestTimeoutMs: 2000,
      minSendIntervalMs: 0,
      socketFactory: mock.factory,
    },
    {
      ingest: async (event) => {
        await orchestrator.ingest('onebot', 'default', event)
      },
      log: () => {},
    },
  )

  return { orchestrator, source, mock, followups, cancels }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 40))
}

describe('OneBot event end to end', () => {
  it('wakes the resident session with the conversation context attached', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectGroupMessage({ groupId: GROUP, userId: 10001, nickname: '某甲', text: '这个页面在移动端上白屏了' })
    await settle()
    expect(h.followups).toHaveLength(1)
    const text = h.followups[0] ?? ''
    expect(text).toContain('channel_id="747348481"')
    // The address the model copies into super110_reply's to: without it a reply
    // in a busy session is a guess.
    expect(text).toContain('reply_to="onebot:default:group:747348481"')
    expect(text).toContain('channel_name="sharepoint"')
    expect(text).toContain('sender="某甲(10001)"')
    expect(text).toContain('白屏了')
  })

  it('interrupts a running turn so the person is answered first', async () => {
    const h = harness('running')
    await h.source.start()
    h.mock.injectGroupMessage({ groupId: GROUP, userId: 10001, text: '在吗' })
    await settle()
    expect(h.cancels).toHaveLength(1)
    expect(h.cancels[0]).toEqual({ kind: 'user' })
    expect(h.followups).toHaveLength(1)
  })

  it('drops the bot\'s own message before it can answer itself', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectGroupMessage({ groupId: GROUP, userId: SELF, raw: '我发的', nickname: '谷谷布' })
    await settle()
    expect(h.followups).toHaveLength(0)
  })

  it('drops a group the deployment never opened', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectGroupMessage({ groupId: 999999, userId: 10001, text: '在吗' })
    await settle()
    expect(h.followups).toHaveLength(0)
  })

  it('drops ambient chatter nobody addressed to the bot', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectGroupMessage({ groupId: GROUP, userId: 10001, raw: '大家早' })
    await settle()
    expect(h.followups).toHaveLength(0)
  })

  it('answers a private message without requiring an at', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectPrivateMessage({ userId: OWNER, text: '在吗' })
    await settle()
    expect(h.followups).toHaveLength(1)
    expect(h.followups[0]).toContain('channel="private"')
  })

  it('does not answer the same message twice when the socket replays it', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectGroupMessage({ groupId: GROUP, userId: 10001, text: '在吗', messageId: 4242 })
    await settle()
    h.mock.injectGroupMessage({ groupId: GROUP, userId: 10001, text: '在吗', messageId: 4242 })
    await settle()
    expect(h.followups).toHaveLength(1)
  })

  it('looks the group name up once and caches it, rather than per message', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectGroupMessage({ groupId: GROUP, userId: 10001, text: '一', messageId: 1 })
    await settle()
    h.mock.injectGroupMessage({ groupId: GROUP, userId: 10001, text: '二', messageId: 2 })
    await settle()
    expect(h.mock.allActions('get_group_info')).toHaveLength(1)
    expect(h.followups).toHaveLength(2)
  })
})
