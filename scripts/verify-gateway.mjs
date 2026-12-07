#!/usr/bin/env node
/**
 * Verify the LLM gateway Super-110 depends on, the way this project actually
 * uses it.
 *
 * This exists because the four things most likely to differ between gateways are
 * also the four things this architecture leans on hardest:
 *
 *   1. streaming usage — the token meter reads `cached_tokens` from it;
 *   2. tool calling — the whole dispatch story rests on it;
 *   3. `response_format: json_schema` — a worker's structured report;
 *   4. `reasoning_effort` — the only switch that actually turns thinking off, and
 *      the reason Super can answer in 200 ms while a worker thinks for 30 s.
 *
 * Exits 0 with a notice when no key is configured, so CI stays green without one.
 *
 * Usage:
 *   SUPER110_LLM_API_KEY=… node scripts/verify-gateway.mjs
 *   SUPER110_LLM_API_KEY=… node scripts/verify-gateway.mjs --model GLM5.2N --base https://…
 */

const args = process.argv.slice(2)
const flag = (name, fallback) => {
  const index = args.indexOf(name)
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback
}

const BASE = flag('--base', process.env.SUPER110_LLM_BASE ?? '')
const MODEL = flag('--model', process.env.SUPER110_LLM_MODEL ?? 'GLM5.2N')
const KEY = (process.env.SUPER110_LLM_API_KEY ?? '').trim()

if (KEY === '') {
  console.log('SKIP: SUPER110_LLM_API_KEY is empty, nothing to verify.')
  process.exit(0)
}
if (BASE === '') {
  console.log('SKIP: pass --base <https://host/v1> (or SUPER110_LLM_BASE), nothing to verify.')
  process.exit(0)
}

const headers = { Authorization: 'Bearer ' + KEY, 'Content-Type': 'application/json' }
const results = []
const record = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail === undefined ? '' : ' — ' + detail))
}

async function chat(body) {
  const started = Date.now()
  const response = await fetch(BASE + '/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: MODEL, ...body }),
  })
  const text = await response.text()
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    parsed = undefined
  }
  return { status: response.status, text, parsed, ms: Date.now() - started }
}

async function checkStreamingUsage() {
  const response = await fetch(BASE + '/chat/completions', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: MODEL,
      max_tokens: 256,
      stream: true,
      stream_options: { include_usage: true },
      messages: [{ role: 'user', content: '数到三，只输出 1 2 3。' }],
    }),
  })
  if (response.status !== 200) return record('streaming usage', false, 'HTTP ' + response.status)
  const raw = await response.text()
  const usageLine = raw
    .split('\n')
    .filter((line) => line.includes('"usage"') && !line.includes('"usage":null'))
    .pop()
  let usage
  try {
    usage = usageLine === undefined ? undefined : JSON.parse(usageLine.slice(5).trim()).usage
  } catch {
    usage = undefined
  }
  record('streaming usage', usage !== undefined && typeof usage.prompt_tokens === 'number', usage === undefined ? 'no usage chunk' : 'prompt=' + usage.prompt_tokens)
}

async function checkToolCalling() {
  const response = await chat({
    max_tokens: 512,
    messages: [{ role: 'user', content: '北京天气怎么样？调用工具查。' }],
    tools: [
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: '查天气',
          parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
        },
      },
    ],
    tool_choice: 'auto',
  })
  const call = response.parsed?.choices?.[0]?.message?.tool_calls?.[0]
  record('tool calling', call?.function?.name === 'get_weather', call === undefined ? 'no tool_calls' : 'arguments=' + String(call.function?.arguments).slice(0, 40))
}

async function checkJsonSchema() {
  const response = await chat({
    max_tokens: 4096,
    messages: [{ role: 'user', content: '把「明天下午三点和产品经理开会」解析成结构化任务。只输出 JSON。' }],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'task',
        strict: true,
        schema: {
          type: 'object',
          properties: {
            title: { type: 'string' },
            due: { type: 'string' },
            people: { type: 'array', items: { type: 'string' } },
          },
          required: ['title', 'due', 'people'],
          additionalProperties: false,
        },
      },
    },
  })
  const content = response.parsed?.choices?.[0]?.message?.content
  let valid = false
  try {
    const parsed = JSON.parse(content)
    valid = typeof parsed.title === 'string' && Array.isArray(parsed.people)
  } catch {
    valid = false
  }
  record('json_schema', valid, valid ? 'valid JSON' : 'content was not schema-shaped')
}

async function checkReasoning(labelled) {
  const response = await chat({
    max_tokens: 1024,
    messages: [{ role: 'user', content: '只回复两个字：收到' }],
    ...(labelled === 'off' ? { reasoning_effort: 'none' } : { reasoning_effort: labelled }),
  })
  const reasoningTokens = response.parsed?.usage?.completion_tokens_details?.reasoning_tokens
  const content = response.parsed?.choices?.[0]?.message?.content
  return { reasoningTokens, content, ms: response.ms }
}

const off = await checkReasoning('off')
const high = await checkReasoning('high')
record(
  'reasoning_effort: off suppresses thinking',
  off.reasoningTokens === 0,
  'reasoning_tokens=' + String(off.reasoningTokens) + ', ' + off.ms + 'ms',
)
// Only `off` is a contract this project depends on: Super must not spend its
// reply latency thinking. A high request that produces zero reasoning tokens is
// the model deciding a two-word answer needs no deliberation — not a gateway
// fault — so it is reported, never asserted.
console.log('INFO reasoning_effort: high produced ' + String(high.reasoningTokens) + ' reasoning tokens (gateway is free to skip thinking on trivial prompts)')
// Latency is reported, not judged: one sample of two short prompts measures the
// network, not the model. The hard facts are the token counts above.
console.log('INFO latency: off=' + off.ms + 'ms high=' + high.ms + 'ms (single sample, not a verdict)')

await checkStreamingUsage()
await checkToolCalling()
await checkJsonSchema()

const failed = results.filter((entry) => !entry.ok)
console.log('\n' + (failed.length === 0 ? 'ALL PASS' : 'FAILED: ' + failed.map((f) => f.name).join(', ')) + ' (' + results.length + ' checks)')
process.exit(failed.length === 0 ? 0 : 1)
