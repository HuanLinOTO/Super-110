import { describe, expect, it } from 'vitest'
import type { SourceHost, ThreadRef } from '@super110/core'
import { OneBotSource } from '../src/source.ts'
import { MockOneBot } from '../src/testing/mock-onebot.ts'

/**
 * The mock's two assertion helpers, used the way a feature test uses them:
 * send something through the real source, then ask the implementation what it
 * saw — either "this just happened" or "this will happen".
 */

const SELF = '2690838570'
const GROUP = 747348481
const group: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: String(GROUP) }

const sink: SourceHost = { ingest: async () => {}, log: () => {} }

async function serving(): Promise<{ mock: MockOneBot; source: OneBotSource }> {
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
    sink,
  )
  await source.start()
  return { mock, source }
}

describe('MockOneBot.expectAction', () => {
  it('returns the latest action, so its parameters can be asserted', async () => {
    const { mock, source } = await serving()
    await source.deliver(group, { text: '在' })
    expect(mock.expectAction('send_group_msg').params['group_id']).toBe(GROUP)
  })

  it('fails when the latest action is a different one', async () => {
    const { mock, source } = await serving()
    await source.deliver(group, { text: '在' })
    expect(() => mock.expectAction('send_private_msg')).toThrow(
      /expected the latest action to be "send_private_msg", got "send_group_msg"/,
    )
  })

  // Not `serving()`: connecting itself asks the implementation who we are, so a
  // live source always has one action on the record.
  it('fails when nothing has been sent at all', () => {
    const mock = new MockOneBot({ selfId: SELF, groupNames: {} })
    expect(() => mock.expectAction('send_group_msg')).toThrow(/no action was sent/)
  })
})

describe('MockOneBot.waitForAction', () => {
  it('resolves when the action is sent after the wait began', async () => {
    const { mock, source } = await serving()
    const pending = mock.waitForAction('send_group_msg', 1000)
    await source.deliver(group, { text: '在' })
    expect((await pending).action).toBe('send_group_msg')
  })

  it('resolves immediately with an action that was already sent', async () => {
    const { mock, source } = await serving()
    await source.deliver(group, { text: '在' })
    const action = await mock.waitForAction('send_group_msg', 1000)
    expect(action.params['group_id']).toBe(GROUP)
  })

  it('rejects instead of hanging when the action never comes', async () => {
    const { mock } = await serving()
    await expect(mock.waitForAction('send_group_msg', 20)).rejects.toThrow(/no "send_group_msg" action within 20ms/)
  })
})
