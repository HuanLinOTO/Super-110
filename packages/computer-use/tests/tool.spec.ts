import { createServer, type IncomingMessage } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Config, computerUseTool, type Desktop } from '../src/index.ts'

type Body = Record<string, unknown>

const cleanup: (() => Promise<void> | void)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function fakeDesktop() {
  const performed: unknown[] = []
  const opened: (string | undefined)[] = []
  let shots = 0
  const desktop: Desktop = {
    screen: { width: 1600, height: 900 },
    async screenshot() {
      shots++
      return Buffer.from('png-' + shots)
    },
    async perform(action) {
      performed.push(action)
    },
    async openBrowser(url) {
      opened.push(url)
    },
  }
  return { desktop, performed, opened, shots: () => shots }
}

/** A Responses endpoint that replays scripted outputs and records requests. */
async function fakeModel(outputs: unknown[], options: { rejectFirstToken?: boolean } = {}) {
  const requests: { auth: string | undefined; body: Body }[] = []
  let served = 0
  const server = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Body
    requests.push({ auth: req.headers.authorization, body })
    if (req.url !== '/v1/responses') {
      res.writeHead(404).end()
      return
    }
    if (options.rejectFirstToken === true && req.headers.authorization === 'Bearer stale') {
      res.writeHead(401, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'expired' } }))
      return
    }
    const output = outputs[served]
    served++
    if (output === undefined) {
      res.writeHead(500, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: { message: 'unexpected request' } }))
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ id: 'resp_' + served, status: 'completed', output }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const { port } = server.address() as { port: number }
  return { baseURL: `http://127.0.0.1:${port}/v1`, requests }
}

function outputDir() {
  const dir = mkdtempSync(join(tmpdir(), 'computer-use-'))
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

const exec = (signal = new AbortController().signal) => ({ signal }) as never

type Tool = { name: string; execute: (args: { task: string; url?: string }, exec: never) => Promise<Record<string, unknown>> }

function tool(config: Partial<Config>, host: Parameters<typeof computerUseTool>[1]): Tool {
  return computerUseTool(Config(config) as Config, host) as unknown as Tool
}

const call = (id: string, actions: unknown[], checks: unknown[] = []) =>
  ({ type: 'computer_call', call_id: id, actions, pending_safety_checks: checks, status: 'completed' })
const message = (text: string) => ({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] })

describe('computer_use', () => {
  it('runs the screenshot loop until the model reports, chaining responses', async () => {
    const model = await fakeModel([
      [{ type: 'reasoning', summary: [] }, call('call_1', [{ type: 'click', x: 10, y: 20 }, { type: 'type', text: 'hello' }])],
      [call('call_2', [{ type: 'keypress', keys: ['ENTER'] }])],
      [message('The form was submitted.')],
    ])
    const fake = fakeDesktop()
    const dir = outputDir()
    const credentials: (string | undefined)[] = []
    const computer = tool({ model: 'gpt-6.2-sol' }, {
      baseURL: model.baseURL,
      credential: async (rejected) => { credentials.push(rejected); return 'token' },
      outputDir: dir,
      desktop: fake.desktop,
    })
    expect(computer.name).toBe('computer_use')
    const result = await computer.execute({ task: 'Submit the form.', url: 'https://example.com/form' }, exec())

    expect(result).toMatchObject({ ok: true, status: 'completed', report: 'The form was submitted.', turns: 3, actions: 3 })
    expect(readFileSync(result['screenshot'] as string).toString()).toBe('png-3')
    expect(fake.opened).toEqual(['https://example.com/form'])
    expect(fake.performed).toEqual([{ type: 'click', x: 10, y: 20 }, { type: 'type', text: 'hello' }, { type: 'keypress', keys: ['ENTER'] }])
    expect(model.requests.every(({ auth }) => auth === 'Bearer token')).toBe(true)

    const [first, second, third] = model.requests.map(({ body }) => body)
    expect(first).toMatchObject({ model: 'gpt-6.2-sol', tools: [{ type: 'computer' }], stream: false, truncation: 'auto' })
    expect(first).not.toHaveProperty('previous_response_id')
    expect(first!['input']).toEqual([{ role: 'user', content: [
      { type: 'input_text', text: 'Submit the form.' },
      { type: 'input_image', image_url: 'data:image/png;base64,' + Buffer.from('png-1').toString('base64'), detail: 'original' },
    ] }])
    expect(second).toMatchObject({ previous_response_id: 'resp_1', input: [{
      type: 'computer_call_output', call_id: 'call_1',
      output: { type: 'computer_screenshot', image_url: 'data:image/png;base64,' + Buffer.from('png-2').toString('base64'), detail: 'original' },
    }] })
    expect(third).toMatchObject({ previous_response_id: 'resp_2', input: [{ type: 'computer_call_output', call_id: 'call_2' }] })
  })

  it('hands every finished run to the host as evidence and survives a failing recorder', async () => {
    const model = await fakeModel([
      [call('call_1', [{ type: 'click', x: 10, y: 20 }])],
      [message('The timer started.')],
      [call('call_2', [{ type: 'click', x: 1, y: 1 }], [{ id: 'sc_1', code: 'malicious_instructions', message: 'Stop here.' }])],
    ])
    const runs: Record<string, unknown>[] = []
    const computer = tool({}, {
      baseURL: model.baseURL, credential: async () => 'token', outputDir: outputDir(), desktop: fakeDesktop().desktop,
      async record(run) {
        runs.push({ ...run })
        if (runs.length === 2) throw new Error('evidence store is down')
      },
    })
    const first = await computer.execute({ task: 'Start the timer.', url: 'https://example.com/' }, exec())
    expect(runs).toEqual([{
      task: 'Start the timer.', url: 'https://example.com/', status: 'completed', turns: 2, actions: 1,
      report: 'The timer started.', screenshot: first['screenshot'],
    }])
    await expect(computer.execute({ task: 'Open settings.' }, exec())).resolves.toMatchObject({ ok: false, status: 'blocked' })
    expect(runs[1]).toMatchObject({ task: 'Open settings.', status: 'blocked', actions: 0 })
  })

  it('stops for a person when the model raises a safety check', async () => {
    const model = await fakeModel([[call('call_1', [{ type: 'click', x: 1, y: 1 }], [{ id: 'sc_1', code: 'malicious_instructions', message: 'The page asks to transfer funds.' }])]])
    const fake = fakeDesktop()
    const computer = tool({}, { baseURL: model.baseURL, credential: async () => 'token', outputDir: outputDir(), desktop: fake.desktop })
    const result = await computer.execute({ task: 'Check the account page.' }, exec())
    expect(result).toMatchObject({ ok: false, status: 'blocked', report: 'The page asks to transfer funds.' })
    expect(fake.performed).toEqual([])
  })

  it('gives up after the turn budget', async () => {
    const model = await fakeModel([[call('call_1', [{ type: 'wait' }])], [call('call_2', [{ type: 'wait' }])]])
    const computer = tool({ maxTurns: 2 }, { baseURL: model.baseURL, credential: async () => 'token', outputDir: outputDir(), desktop: fakeDesktop().desktop })
    const result = await computer.execute({ task: 'Wait forever.' }, exec())
    expect(result).toMatchObject({ ok: false, status: 'incomplete', turns: 2, actions: 2 })
    expect(model.requests).toHaveLength(2)
  })

  it('refreshes a rejected credential once', async () => {
    const model = await fakeModel([[message('Done.')]], { rejectFirstToken: true })
    const issued: (string | undefined)[] = []
    const computer = tool({}, {
      baseURL: model.baseURL,
      credential: async (rejected) => { issued.push(rejected); return rejected === undefined ? 'stale' : 'fresh' },
      outputDir: outputDir(),
      desktop: fakeDesktop().desktop,
    })
    const result = await computer.execute({ task: 'Open the page.' }, exec())
    expect(result).toMatchObject({ ok: true, report: 'Done.' })
    expect(issued).toEqual([undefined, 'stale'])
    expect(model.requests.map(({ auth }) => auth)).toEqual(['Bearer stale', 'Bearer fresh'])
  })

  it('reports model errors without throwing', async () => {
    const model = await fakeModel([])
    const dir = outputDir()
    const computer = tool({}, { baseURL: model.baseURL, credential: async () => 'token', outputDir: dir, desktop: fakeDesktop().desktop })
    const result = await computer.execute({ task: 'Anything.' }, exec())
    expect(result).toEqual({ ok: false, error: 'The computer-use model request failed with HTTP 500: unexpected request' })
    expect(existsSync(join(dir, 'screen.png'))).toBe(false)
  })

  it('validates input before touching the desktop', async () => {
    const fake = fakeDesktop()
    const computer = tool({}, { baseURL: 'http://127.0.0.1:9/v1', credential: async () => 'token', outputDir: outputDir(), desktop: fake.desktop })
    expect(await computer.execute({ task: '  ' }, exec())).toEqual({ ok: false, error: 'A task is required.' })
    expect(await computer.execute({ task: 'Go.', url: 'file:///etc/passwd' }, exec())).toEqual({ ok: false, error: 'url must be an http(s) address.' })
    expect(fake.opened).toEqual([])
  })

  it('uses the configured endpoint and key over the host gateway', async () => {
    const model = await fakeModel([[message('Done.')]])
    process.env['SUPER110_CUA_TEST_KEY'] = 'configured-key'
    cleanup.push(() => { delete process.env['SUPER110_CUA_TEST_KEY'] })
    const computer = tool({ baseURL: model.baseURL, apiKeyEnv: 'SUPER110_CUA_TEST_KEY' }, {
      baseURL: 'http://127.0.0.1:9/v1',
      credential: async () => { throw new Error('host credential must not be used') },
      outputDir: outputDir(),
      desktop: fakeDesktop().desktop,
    })
    expect(await computer.execute({ task: 'Go.' }, exec())).toMatchObject({ ok: true })
    expect(model.requests[0]?.auth).toBe('Bearer configured-key')
  })

  it('requires an endpoint and credential', () => {
    expect(() => tool({}, { outputDir: outputDir() })).toThrow('computer_use requires a model endpoint and credential')
  })
})
