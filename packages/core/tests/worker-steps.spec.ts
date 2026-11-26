import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { type WorkerStep, WorkerSteps, toolTitle } from '../src/agent/worker-steps.ts'

const event = (type: string, time: number, data: object) => ({ type, seq: time, time, data }) as unknown as SessionEvent

it('turns reasoning and finished tool calls into timed steps', () => {
  const steps: WorkerStep[] = []
  const recorder = new WorkerSteps((step) => steps.push(step))
  recorder.observe(event('step/start', 1_000, { turn: 1, step: 1 }))
  recorder.observe(event('assistant/message', 10_000, {
    turn: 1, step: 1, stream: [],
    message: { role: 'assistant', content: [{ type: 'reasoning', text: 'Check the tests first.' }, { type: 'tool-call', id: 'c1', name: 'shell', arguments: '{}' }] },
  }))
  recorder.observe(event('tool/call', 10_000, { turn: 1, step: 1, callId: 'c1', name: 'shell', arguments: '{"command":"pnpm test\\n--run"}' }))
  recorder.observe(event('tool/call', 10_000, { turn: 1, step: 1, callId: 'c2', name: 'read_file', arguments: '{"path":"README.md"}' }))
  recorder.observe(event('tool/result', 14_200, { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c1', content: [{ type: 'text', text: '3 passed' }] } }))
  recorder.observe(event('tool/result', 10_300, { turn: 1, step: 1, error: { name: 'E', code: 'ENOENT' }, message: { role: 'tool', toolCallId: 'c2', isError: true, content: [] } }))
  recorder.observe(event('tool/result', 10_400, { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c2', content: [] } }))
  expect(steps).toEqual([
    { kind: 'thought', title: '', body: 'Check the tests first.', status: 'completed', startedAt: 1_000, durationMs: 9_000 },
    { kind: 'tool', title: 'Ran pnpm test', body: '$ pnpm test\n--run\n\n3 passed', status: 'completed', startedAt: 10_000, durationMs: 4_200 },
    { kind: 'tool', title: 'Read README.md', body: '', status: 'failed', startedAt: 10_000, durationMs: 300 },
  ])
})

it('names tool calls the way a reader would', () => {
  expect(toolTitle('grep', '{"pattern":"TODO","path":"src"}')).toBe('Searched TODO')
  expect(toolTitle('edit_file', '{"file_path":"a.ts","old":"x"}')).toBe('Edited a.ts')
  expect(toolTitle('super110_nearbot_artifact', '{"name":"report.md"}')).toBe('super110_nearbot_artifact report.md')
  expect(toolTitle('todo', 'not json')).toBe('todo')
  const steps: WorkerStep[] = []
  const recorder = new WorkerSteps((step) => steps.push(step))
  recorder.observe(event('tool/call', 0, { turn: 1, step: 1, callId: 'c', name: 'grep', arguments: '{"pattern":"TODO","path":"src"}' }))
  recorder.observe(event('tool/result', 5, { turn: 1, step: 1, message: { role: 'tool', toolCallId: 'c', content: [{ type: 'text', text: 'src/a.ts:1' }] } }))
  expect(steps[0]!.body).toBe('{\n  "path": "src"\n}\n\nsrc/a.ts:1')
})
