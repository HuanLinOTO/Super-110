import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Orchestrator } from '@super110/core'
import type { Config } from '@super110/core'
import { SlackSource, type SlackSourceOptions } from '../src/source.ts'
import { MockSlack } from '../src/testing/mock-slack.ts'

/**
 * The chain no unit test covers: a real Slack event, through the real source's
 * normalizer, into the real orchestrator's admission gate, landing as a follow-up
 * on the resident session with the conversation context attached.
 *
 * Only the transport and the cordis services are stand-ins; every decision in
 * between is the production code path. The transport is the shipped
 * {@link MockSlack}, which speaks the real JSON payloads and envelopes.
 */

const BOT = 'U0BOT'
const GROUP = 'C0GROUP'
const DM = 'D0OWNER'
const OWNER = 'U0OWNER'
const ALICE = 'U0ALICE'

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
    md2imgMaxMarkdownChars: 8000,
    leadUpCount: 4,
    maxOutputTokens: 32_768,
    workerReasoningEffort: 'off',
    permissionPreset: 'workspace-write',
    workerAgentPreset: 'super110-worker',
    superAgentPreset: 'super110-router',
    owners: [OWNER],
    admins: [],
    permissionPolicy: {},
    adminOnlyGroups: [],
    persona: '',
    listenMode: 'allowlist',
    // Full addresses on purpose: the same id on another platform is another
    // conversation.
    listen: ['slack:default:group:' + GROUP, 'slack:default:private:' + DM],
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
      resume: async (options: { setup?: (context: Context) => void }) => {
        options.setup?.(ctx as unknown as Context)
        return { agent, dispose: async () => {} }
      },
      create: async (options: { setup?: (context: Context) => void }) => {
        options.setup?.(ctx as unknown as Context)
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

  const orchestrator = new Orchestrator({ ctx, config: config(), stateDir: '/tmp/super110-slack-e2e' })
  const mock = new MockSlack({ userId: BOT, userName: 'super110', botId: 'B0BOT' })
  const options: SlackSourceOptions = {
    instance: 'default',
    botToken: 'xoxb-secret',
    appToken: 'xapp-secret',
    apiBaseUrl: 'https://slack.test/api',
    reconnectDelayMs: 10,
    requestTimeoutMs: 2000,
    minSendIntervalMs: 0,
    fetch: mock.fetch,
    socketFactory: mock.socketFactory,
  }
  orchestrator.registerSource({
    kind: 'slack',
    create: (instance, raw, host) => new SlackSource({ ...(raw as SlackSourceOptions), instance }, host),
  })
  const started = orchestrator.startSource('slack', 'default', options)
  return { orchestrator, mock, followups, cancels, started }
}

/** Wait for a condition; running out of time is a test failure (no fixed sleeps). */
async function until(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const started = Date.now()
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('timed out waiting')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Yield a few event-loop turns, to assert that nothing happened. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 120))
}

describe('Slack events end to end', () => {
  it('wakes the resident session for a group mention, carrying channel and sender', async () => {
    const h = harness()
    await h.started
    h.mock.pushMessage({
      channel: GROUP,
      channelType: 'channel',
      userId: ALICE,
      text: '<@U0BOT> 这个页面在移动端上白屏了',
      asMention: true,
    })
    await until(() => h.followups.length === 1)
    const prompt = h.followups[0] ?? ''
    expect(prompt).toContain('source="slack"')
    expect(prompt).toContain('channel="group"')
    expect(prompt).toContain('channel_id="' + GROUP + '"')
    expect(prompt).toContain('reply_to="slack:default:group:' + GROUP + '"')
    expect(prompt).toContain('sender="' + ALICE + '(' + ALICE + ')"')
    expect(prompt).toContain('addressed="true"')
    expect(prompt).toContain('白屏了')
    await h.orchestrator.dispose()
  })

  it('wakes exactly once when one message arrives as both message and app_mention', async () => {
    const h = harness()
    await h.started
    // Slack pushes two frames for one message: same ts, different event_id. Only a
    // channel+ts idempotency key dedupes that.
    const ts = '1700000009.000100'
    h.mock.pushMessage({ channel: GROUP, channelType: 'channel', userId: ALICE, text: '<@U0BOT> 在吗', asMention: true, ts })
    h.mock.pushMessage({ channel: GROUP, channelType: 'channel', userId: ALICE, text: '<@U0BOT> 在吗', ts })
    await until(() => h.followups.length === 1)
    await settle()
    expect(h.followups).toHaveLength(1)
    await h.orchestrator.dispose()
  })

  it('drops group chatter nobody addressed, waking nothing', async () => {
    const h = harness()
    await h.started
    h.mock.pushMessage({ channel: GROUP, channelType: 'channel', userId: ALICE, text: '大家早' })
    await settle()
    expect(h.followups).toHaveLength(0)
    await h.orchestrator.dispose()
  })

  it('answers a DM without requiring an @', async () => {
    const h = harness()
    await h.started
    h.mock.pushMessage({ channel: DM, channelType: 'im', userId: OWNER, text: '在吗' })
    await until(() => h.followups.length === 1)
    expect(h.followups[0]).toContain('channel="private"')
    await h.orchestrator.dispose()
  })

  it('drops another bot message before the model can see it', async () => {
    const h = harness()
    await h.started
    h.mock.pushMessage({
      channel: GROUP,
      channelType: 'channel',
      userId: undefined,
      botId: 'B0OTHER',
      text: '<@U0BOT> beep',
      asMention: true,
    })
    await settle()
    expect(h.followups).toHaveLength(0)
    await h.orchestrator.dispose()
  })

  it('resolves the quoted sentence for a thread reply (source.message through the real orchestrator)', async () => {
    const h = harness()
    await h.started
    const root = h.mock.pushMessage({ channel: GROUP, channelType: 'channel', userId: ALICE, text: '页面白屏了' })
    await settle()
    h.mock.pushMessage({
      channel: GROUP,
      channelType: 'channel',
      userId: OWNER,
      text: '<@U0BOT> 这个呢',
      asMention: true,
      threadTs: root.ts,
    })
    await until(() => h.followups.length === 1)
    const prompt = h.followups[0] ?? ''
    expect(prompt).toContain('[引用 ' + ALICE + '(' + ALICE + ')：页面白屏了]')
    await h.orchestrator.dispose()
  })

  it('brings the previous few messages along when it wakes (source.history through the real orchestrator)', async () => {
    const h = harness()
    await h.started
    h.mock.pushMessage({ channel: GROUP, channelType: 'channel', userId: ALICE, text: '先看下日志' })
    await settle()
    h.mock.pushMessage({
      channel: GROUP,
      channelType: 'channel',
      userId: OWNER,
      text: '<@U0BOT> 那个问题还在',
      asMention: true,
    })
    await until(() => h.followups.length === 1)
    const prompt = h.followups[0] ?? ''
    expect(prompt).toContain('先看下日志')
    await h.orchestrator.dispose()
  })

  it('interrupts a running turn so the person is answered first', async () => {
    const h = harness('running')
    await h.started
    h.mock.pushMessage({ channel: DM, channelType: 'im', userId: OWNER, text: '在吗' })
    await until(() => h.followups.length === 1)
    expect(h.cancels).toHaveLength(1)
    expect(h.cancels[0]).toEqual({ kind: 'user' })
    await h.orchestrator.dispose()
  })
})
