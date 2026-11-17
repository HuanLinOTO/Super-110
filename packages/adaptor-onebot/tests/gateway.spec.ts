import { describe, expect, it } from 'vitest'
import { describeToolContract } from '@super110/core'
import type { OneBotSource } from '../src/source.ts'
import type { OneBotResponse } from '../src/transport.ts'
import { onebotTool } from '../src/tools.ts'

interface Sent {
  readonly action: string
  readonly params: Record<string, unknown>
}

/** Just enough of a source for the tool: it answers with whatever the test set. */
function stub(answer: OneBotResponse | Error): { source: OneBotSource; sent: Sent[] } {
  const sent: Sent[] = []
  const source = {
    call: async (action: string, params: Record<string, unknown> = {}) => {
      sent.push({ action, params })
      if (answer instanceof Error) throw answer
      return answer
    },
  } as unknown as OneBotSource
  return { source, sent }
}

const denied: readonly string[] = ['bot_exit', 'set_group_leave']

function toolOf(answer: OneBotResponse | Error, deniedList: readonly string[] = denied) {
  const harness = stub(answer)
  return { ...harness, tool: onebotTool({ source: () => harness.source, denied: deniedList }) }
}

describeToolContract({ describe, it }, {
  label: 'super110_onebot',
  tool: onebotTool({ source: () => undefined, denied }),
})

describe('super110_onebot', () => {
  it('hands the action and its parameters to the platform untouched', async () => {
    const { tool, sent } = toolOf({ status: 'ok', retcode: 0, data: { message_id: 2002233 } })
    const result = (await tool.execute({
      action: 'send_group_msg',
      params: { group_id: '747348481', message: [{ type: 'text', data: { text: '在' } }] },
    })) as Record<string, unknown>
    expect(sent).toEqual([{
      action: 'send_group_msg',
      params: { group_id: '747348481', message: [{ type: 'text', data: { text: '在' } }] },
    }])
    expect(result['ok']).toBe(true)
    expect(result['retcode']).toBe(0)
    expect(result['data']).toEqual({ message_id: 2002233 })
  })

  it('calls an action that takes no parameters', async () => {
    const { tool, sent } = toolOf({ status: 'ok', retcode: 0, data: [{ group_id: 1 }] })
    const result = (await tool.execute({ action: 'get_group_list' })) as Record<string, unknown>
    expect(sent).toEqual([{ action: 'get_group_list', params: {} }])
    expect(result['ok']).toBe(true)
  })

  it('says the adapter is down rather than pretending the action ran', async () => {
    const tool = onebotTool({ source: () => undefined, denied })
    const result = (await tool.execute({ action: 'get_group_list' })) as Record<string, unknown>
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('offline')
  })

  it('refuses an empty action name before reaching the platform', async () => {
    const { tool, sent } = toolOf({ status: 'ok', retcode: 0 })
    const result = (await tool.execute({ action: '  ' })) as Record<string, unknown>
    expect(result['reason']).toBe('bad-action')
    expect(sent).toEqual([])
  })

  it('refuses a denied action without sending it', async () => {
    const { tool, sent } = toolOf({ status: 'ok', retcode: 0 })
    const result = (await tool.execute({ action: 'bot_exit' })) as Record<string, unknown>
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('denied')
    expect(sent).toEqual([])
  })

  it('parses parameters that arrived as a JSON string', async () => {
    // GLM5.2N sends `"{\"user_id\": \"1\"}"` often enough that refusing it
    // rejected every call that carried parameters at all.
    const { tool, sent } = toolOf({ status: 'ok', retcode: 0, data: null })
    const result = (await tool.execute({
      action: 'send_poke',
      params: '{"user_id": "3942560366"}',
    } as unknown as { action: string })) as Record<string, unknown>
    expect(result['ok']).toBe(true)
    expect(sent).toEqual([{ action: 'send_poke', params: { user_id: '3942560366' } }])
  })

  it('refuses a parameters string that is not JSON, and says what it wanted', async () => {
    const { tool, sent } = toolOf({ status: 'ok', retcode: 0 })
    const result = (await tool.execute({ action: 'get_group_list', params: 'group_id=1' } as unknown as { action: string })) as Record<string, unknown>
    expect(result['reason']).toBe('bad-params')
    expect(String(result['message'])).toContain('JSON')
    expect(sent).toEqual([])
  })

  it('passes a platform refusal through in the platform own words', async () => {
    const { tool } = toolOf({ status: 'failed', retcode: 1403, data: null, wording: '权限不足' })
    const result = (await tool.execute({ action: 'set_group_ban', params: { group_id: '1', user_id: '2', duration: 60 } })) as Record<string, unknown>
    expect(result['ok']).toBe(false)
    expect(result['retcode']).toBe(1403)
    expect(result['error']).toBe('权限不足')
  })

  it('turns an infrastructure failure into an answer instead of throwing', async () => {
    const { tool } = toolOf(new Error('onebot: action "get_group_list" timed out after 15000ms'))
    const result = (await tool.execute({ action: 'get_group_list' })) as Record<string, unknown>
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('failed')
    expect(String(result['message'])).toMatch(/timed out/)
  })

  it('suggests the closest name when the action looks like a typo', async () => {
    const { tool } = toolOf({ status: 'failed', retcode: 1401, data: null })
    const result = (await tool.execute({ action: 'get_group_member_lists' })) as Record<string, unknown>
    expect(result['ok']).toBe(false)
    expect(String(result['suggestion'])).toContain('get_group_member_list')
  })

  it('suggests nothing when a real action was merely refused', async () => {
    const { tool } = toolOf({ status: 'failed', retcode: 1403, data: null, wording: '权限不足' })
    const result = (await tool.execute({ action: 'set_group_ban', params: { group_id: '1' } })) as Record<string, unknown>
    expect(result['suggestion']).toBeUndefined()
  })

  it('cuts a long list to a prefix and says how many rows there were', async () => {
    const members = Array.from({ length: 4000 }, (_unused, index) => ({
      user_id: index,
      nickname: '成员' + String(index),
      card: '',
    }))
    const { tool } = toolOf({ status: 'ok', retcode: 0, data: members })
    const result = (await tool.execute({ action: 'get_group_member_list', params: { group_id: '1' } })) as Record<string, unknown>
    const kept = result['data'] as unknown[]
    expect(kept.length).toBeGreaterThan(0)
    expect(kept.length).toBeLessThan(members.length)
    expect(String(result['note'])).toContain('4000')
    // The prefix is real rows, not a string that happens to start like JSON.
    expect(kept[0]).toMatchObject({ user_id: 0 })
  })

  it('cuts an oversized object to readable text rather than guessing at fields', async () => {
    const { tool } = toolOf({ status: 'ok', retcode: 0, data: { blob: 'x'.repeat(60_000) } })
    const result = (await tool.execute({ action: 'get_status' })) as Record<string, unknown>
    expect(typeof result['data']).toBe('string')
    expect(String(result['note'])).toMatch(/返回 \d+ 字节/)
    expect(String(result['note'])).toContain('超过单次上限')
  })
})
