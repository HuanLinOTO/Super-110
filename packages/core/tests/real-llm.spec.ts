/**
 * The one test that talks to a real model.
 *
 * Everything else in this repository mocks the LLM, which is right — but it
 * also means nothing here would notice a gateway that stopped honouring
 * `tool_calls`, or a route that quietly lost `usage`. This spec spends one
 * round trip of real money to check the three things the whole system depends
 * on: prose comes back, a tool can be called, and the usage block is real.
 *
 * Skipped without credentials, so a clone with no key still runs green.
 */
import { describe, expect, it } from 'vitest'

const apiKey = (process.env['SUPER110_LLM_API_KEY'] ?? '').trim()
// No default endpoint on purpose: a clone names its own gateway. A default here
// would be somebody's internal hostname sitting in a public repository.
const baseUrl = (process.env['SUPER110_LLM_BASE_URL'] ?? '').replace(/\/+$/, '')
const model = (process.env['SUPER110_LLM_MODEL'] ?? 'GLM5.2N').trim()

interface ChatResponse {
  choices?: { message?: { content?: string | null; tool_calls?: { function?: { name?: string; arguments?: string } }[] }; finish_reason?: string }[]
  usage?: { prompt_tokens?: number; completion_tokens?: number }
}

async function chat(body: Record<string, unknown>): Promise<ChatResponse> {
  const response = await fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({ model, max_tokens: 4096, ...body }),
  })
  if (!response.ok) throw new Error('gateway ' + String(response.status) + ': ' + (await response.text()).slice(0, 300))
  return (await response.json()) as ChatResponse
}

describe.skipIf(apiKey === '' || baseUrl === '')('real model end to end', () => {
  it('answers prose and reports usage', async () => {
    const reply = await chat({
      messages: [{ role: 'user', content: '只回答两个字：收到' }],
      reasoning_effort: 'none',
    })
    const content = reply.choices?.[0]?.message?.content ?? ''
    expect(content.length).toBeGreaterThan(0)
    expect(reply.usage?.prompt_tokens ?? 0).toBeGreaterThan(0)
    expect(reply.usage?.completion_tokens ?? 0).toBeGreaterThan(0)
  }, 60_000)

  it('can be made to call a tool, which is how Super delegates', async () => {
    const reply = await chat({
      messages: [{ role: 'user', content: '用 super110_dispatch 把「查一下这句话有多少个字」派出去，别自己算。' }],
      reasoning_effort: 'none',
      tools: [
        {
          type: 'function',
          function: {
            name: 'super110_dispatch',
            description: '把一件需要动手的活派给下属代理，立刻返回票据号。',
            parameters: {
              type: 'object',
              properties: { goal: { type: 'string', description: '做完时世界应该是什么样子' } },
              required: ['goal'],
            },
          },
        },
      ],
    })
    const calls = reply.choices?.[0]?.message?.tool_calls ?? []
    expect(calls.length).toBeGreaterThan(0)
    expect(calls[0]?.function?.name).toBe('super110_dispatch')
    const args = JSON.parse(calls[0]?.function?.arguments ?? '{}') as { goal?: string }
    expect((args.goal ?? '').length).toBeGreaterThan(0)
  }, 60_000)
})
