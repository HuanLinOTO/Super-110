import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { Orchestrator, Config as coreConfigSchema } from '@super110/core'
import type { Config } from '@super110/core'
import { MatrixSource } from '../src/source.ts'
import { MockMatrix } from '../src/testing/mock-matrix.ts'

/**
 * The chain no unit test covers: a real Matrix event, through the real source's
 * normalizer, into the real orchestrator's admission gate, landing as a follow-up
 * on the resident session with the conversation context attached.
 *
 * Only the transport and the cordis services are stand-ins; every decision in
 * between is the production code path. The transport is the shipped
 * {@link MockMatrix}, which speaks the real Client-Server API envelopes.
 */

const BOT = '@super110:mock.server'
const ALICE = '@alice:mock.server'
const OWNER = '@owner:mock.server'
const ROOM = '!abc:mock.server'
const DM = '!dm:mock.server'

function config(): Config {
  return coreConfigSchema({
    stateDir: '',
    owners: [OWNER],
    // Full addresses on purpose: a room id is only unique within a platform, and a
    // direct room is a room id here, not a user id.
    listen: ['matrix:default:group:' + ROOM, 'matrix:default:private:' + DM],
    // No lead-up reads: every test here is about admission, and a history read
    // would add a request per wake-up.
    leadUpCount: 0,
  }) as Config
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

  const orchestrator = new Orchestrator({ ctx, config: config(), stateDir: '/tmp/super110-matrix-e2e' })
  const mock = new MockMatrix({
    userId: BOT,
    displayName: 'Super',
    password: 'mock-password',
    roomNames: { [ROOM]: 'sharepoint' },
    directRooms: { [OWNER]: [DM] },
  })

  const source = new MatrixSource(
    {
      instance: 'default',
      homeserverUrl: 'http://mock.server',
      accessToken: mock.token,
      userId: '',
      password: '',
      pollTimeoutMs: 120,
      reconnectDelayMs: 20,
      requestTimeoutMs: 2000,
      minSendIntervalMs: 0,
      fetch: mock.fetch,
    },
    {
      ingest: async (event) => {
        await orchestrator.ingest('matrix', 'default', event)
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

describe('Matrix event end to end', () => {
  it('wakes the resident session for a room message that mentions the bot', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectMessage({
      roomId: ROOM,
      sender: ALICE,
      body: BOT + ' 这个页面在移动端上白屏了',
      mentions: [BOT],
    })
    await until(() => h.followups.length === 1)
    const prompt = h.followups[0] ?? ''
    expect(prompt).toContain('channel_id="' + ROOM + '"')
    expect(prompt).toContain('channel_name="sharepoint"')
    expect(prompt).toContain('sender="alice(@alice:mock.server)"')
    expect(prompt).toContain('白屏了')
    await h.source.stop()
  })

  it('drops ambient room chatter nobody addressed to the bot', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectMessage({ roomId: ROOM, sender: ALICE, body: '大家早' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(h.followups).toHaveLength(0)
    await h.source.stop()
  })

  it('drops the bot\'s own message before it can answer itself', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectMessage({ roomId: ROOM, sender: BOT, body: '我发的', mentions: [BOT] })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(h.followups).toHaveLength(0)
    await h.source.stop()
  })

  it('answers a direct room without requiring a mention', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectMessage({ roomId: DM, sender: OWNER, body: '在吗' })
    await until(() => h.followups.length === 1)
    expect(h.followups[0]).toContain('channel="private"')
    await h.source.stop()
  })

  it('wakes on a reply to one of the bot\'s own messages', async () => {
    const h = harness()
    await h.source.start()
    const own = h.mock.injectMessage({ roomId: ROOM, sender: BOT, body: '我来看看' })
    h.mock.injectMessage({ roomId: ROOM, sender: ALICE, body: '这个呢', replyTo: own.event_id })
    await until(() => h.followups.length === 1)
    expect(h.followups[0]).toContain('这个呢')
    await h.source.stop()
  })

  it('does not answer the same event twice when a sync replays it', async () => {
    const h = harness()
    await h.source.start()
    h.mock.injectMessage({ roomId: DM, sender: OWNER, body: '在吗', eventId: '$replayed' })
    h.mock.injectMessage({ roomId: DM, sender: OWNER, body: '在吗', eventId: '$replayed' })
    await until(() => h.followups.length === 1)
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(h.followups).toHaveLength(1)
    await h.source.stop()
  })

  it('interrupts a running turn so the person is answered first', async () => {
    const h = harness('running')
    await h.source.start()
    h.mock.injectMessage({ roomId: DM, sender: OWNER, body: '在吗' })
    await until(() => h.followups.length === 1)
    expect(h.cancels).toHaveLength(1)
    expect(h.cancels[0]).toEqual({ kind: 'user' })
    await h.source.stop()
  })
})
