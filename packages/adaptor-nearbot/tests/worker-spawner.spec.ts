import { createServer } from 'node:http'
import { afterEach, expect, it } from 'vitest'
import { NEARBOT_KIND, NearBotBridge } from '../src/source.ts'
import { NearBotWorkerSpawner } from '../src/worker-spawner.ts'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

/** A Control that records bridge events; `legacy` rejects fields an older release does not know. */
async function control(legacy: boolean) {
  const events: Record<string, unknown>[] = []
  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (chunk) => { raw += chunk })
    req.on('end', () => {
      const event = JSON.parse(raw) as Record<string, unknown>
      events.push(event)
      if (legacy && 'options' in event) {
        res.writeHead(400, { 'Content-Type': 'application/json' }).end(JSON.stringify({ error: 'invalid JSON body' }))
        return
      }
      res.writeHead(204).end()
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  const bridge = new NearBotBridge({ url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, token: 'b'.repeat(64) })
  return { spawner: new NearBotWorkerSpawner(bridge, 'bot-1', () => {}), events }
}

const owner = { source: NEARBOT_KIND, channel: 'session', botId: 'bot-1', id: 'chat-1', replyToMessageId: 'command-1' } as never

it('escalates a Worker question with suggested answers', async () => {
  const { spawner, events } = await control(false)
  await spawner.askPerson('session-1', 'result-1', 'Which version?', owner, ['Version 1', 'Version 2'])
  expect(events).toEqual([{
    type: 'worker.session.question', sessionId: 'session-1', resultId: 'result-1', body: 'Which version?',
    options: ['Version 1', 'Version 2'],
  }])
})

it('omits options when there are none', async () => {
  const { spawner, events } = await control(false)
  await spawner.askPerson('session-1', 'result-1', 'Which version?', owner)
  expect(events).toEqual([{ type: 'worker.session.question', sessionId: 'session-1', resultId: 'result-1', body: 'Which version?' }])
})

it('still escalates the question to a Control release without suggested answers', async () => {
  const { spawner, events } = await control(true)
  await spawner.askPerson('session-1', 'result-1', 'Which version?', owner, ['Version 1'])
  expect(events).toHaveLength(2)
  expect(events[1]).toEqual({ type: 'worker.session.question', sessionId: 'session-1', resultId: 'result-1', body: 'Which version?' })
})
