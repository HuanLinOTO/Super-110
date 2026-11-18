import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Orchestrator } from '@super110/core'
import type { Config } from '@super110/core'
import { TelegramSource } from '../src/source.ts'
import { MockTelegram } from '../src/testing/mock-telegram.ts'

/**
 * The chain no unit test covers: a real Telegram update, through the real
 * source's normalizer, into the real orchestrator's admission gate, landing as a
 * follow-up on the resident session with the conversation context attached.
 *
 * Only the transport and the cordis services are stand-ins; every decision in
 * between is the production code path. The transport is the shipped
 * {@link MockTelegram}, which speaks the real JSON envelopes.
 */

const BOT = 7_000_000_001
const GROUP = -1001234567890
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
    // Full addresses on purpose: the same number on another platform, or in
    // another kind of chat on this one, must not open anything here.
    listen: ['telegram:default:group:' + String(GROUP), 'telegram:default:private:' + String(OWNER)],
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

  const orchestrator = new Orchestrator({ ctx, config: config(), stateDir: '/tmp/super110-tg-e2e' })
  const mock = new MockTelegram({ id: BOT, username: 'super110_bot' })

  const source = new TelegramSource(
    {
      instance: 'default',
      token: 'secret-token',
      apiBaseUrl: 'https://api.telegram.org',
      pollTimeoutSec: 1,
      reconnectDelayMs: 20,
      requestTimeoutMs: 2000,
      minSendIntervalMs: 0,
      fetch: mock.fetch,
    },
    {
      ingest: async (event) => {
        await orchestrator.ingest('telegram', 'default', event)
      },
      log: () => {},
    },
  )

  return { orchestrator, source, mock, followups, cancels }
}

async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('Telegram update end to end', () => {
  it('wakes the resident session for a group message that at-mentions the bot', async () => {
    const h = harness()
    await h.source.start()
    const text = '@super110_bot 这个页面在移动端上白屏了'
    h.mock.injectMessage({
      chatId: GROUP,
      chatType: 'supergroup',
      chatTitle: 'sharepoint',
      fromId: 10001,
      fromName: '某甲',
      text,
      entities: [{ type: 'mention', offset: 0, length: '@super110_bot'.length }],
    })
    await until(() => h.followups.length === 1)
    const prompt = h.followups[0] ?? ''
    expect(prompt).toContain('channel_id="' + String(GROUP) + '"')
    expect(prompt).toContain('reply_to="telegram:default:group:' + String(GROUP) + '"')
    expect(prompt).toContain('channel_name="sharepoint"')
    expect(prompt).toContain('sender="某甲(10001)"')
    expect(prompt).toContain('白屏了')
    await h.source.stop()
  })

  it('drops ambient group chatter nobody addressed to the bot', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectMessage({ chatId: GROUP, chatType: 'supergroup', fromId: 10001, text: '大家早' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(h.followups).toHaveLength(0)
    await h.source.stop()
  })

  it('answers a private message without requiring an at', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectMessage({ chatId: OWNER, chatType: 'private', fromId: OWNER, text: '在吗' })
    await until(() => h.followups.length === 1)
    expect(h.followups[0]).toContain('channel="private"')
    await h.source.stop()
  })

  it('drops a private chat the deployment never opened', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectMessage({ chatId: 555000111, chatType: 'private', fromId: 555000111, text: '在吗' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(h.followups).toHaveLength(0)
    await h.source.stop()
  })

  it('drops another bot before the model can answer it', async () => {
    const h = harness()
    await h.source.start()
    const text = '@super110_bot beep'
    h.mock.injectMessage({
      chatId: GROUP,
      chatType: 'supergroup',
      fromId: 999001,
      fromIsBot: true,
      text,
      entities: [{ type: 'mention', offset: 0, length: '@super110_bot'.length }],
    })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(h.followups).toHaveLength(0)
    await h.source.stop()
  })

  it('interrupts a running turn so the person is answered first', async () => {
    const h = harness('running')
    await h.source.start()
    h.mock.injectMessage({ chatId: OWNER, chatType: 'private', fromId: OWNER, text: '在吗' })
    await until(() => h.followups.length === 1)
    expect(h.cancels).toHaveLength(1)
    expect(h.cancels[0]).toEqual({ kind: 'user' })
    await h.source.stop()
  })
})
