import type { SessionEvent } from '@deepseek-ai/dsh-session'

export type WorkerStep = {
  kind: 'thought' | 'tool'
  title: string
  body: string
  status: 'completed' | 'failed'
  startedAt: number
  durationMs: number
}

/** Folds a Worker's durable session events into finished reasoning and tool steps. */
export class WorkerSteps {
  private readonly starts = new Map<string, number>()
  private readonly calls = new Map<string, { name: string; arguments: string; time: number }>()

  constructor(private readonly record: (step: WorkerStep) => void) {}

  observe(event: SessionEvent): void {
    if (event.type === 'step/start') {
      this.starts.set(event.data.turn + ':' + event.data.step, event.time)
    } else if (event.type === 'assistant/message') {
      const startedAt = this.starts.get(event.data.turn + ':' + event.data.step) ?? event.time
      const body = event.data.message.content.flatMap((part) => part.type === 'reasoning' ? [part.text] : []).join('\n\n').trim()
      if (body !== '') this.record({ kind: 'thought', title: '', body, status: 'completed', startedAt, durationMs: event.time - startedAt })
    } else if (event.type === 'tool/call') {
      this.calls.set(event.data.callId, { name: event.data.name, arguments: event.data.arguments, time: event.time })
    } else if (event.type === 'tool/result') {
      const { message, error } = event.data
      const call = this.calls.get(message.toolCallId)
      if (call === undefined) return
      this.calls.delete(message.toolCallId)
      const output = message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('\n').trim()
      this.record({
        kind: 'tool',
        title: toolTitle(call.name, call.arguments),
        body: [prettyArguments(call.arguments), output].filter((part) => part !== '').join('\n\n'),
        status: error !== undefined || message.isError ? 'failed' : 'completed',
        startedAt: call.time,
        durationMs: event.time - call.time,
      })
    }
  }
}

const verbs: [RegExp, string, readonly string[]][] = [
  [/shell|bash|exec|command|terminal/i, 'Ran', ['command', 'cmd', 'script']],
  [/grep|search|glob|find|query/i, 'Searched', ['pattern', 'query', 'glob', 'regex', 'path']],
  [/edit|patch|replace/i, 'Edited', ['path', 'file_path', 'filePath', 'file']],
  [/write|create/i, 'Wrote', ['path', 'file_path', 'filePath', 'file']],
  [/read|view|cat|open/i, 'Read', ['path', 'file_path', 'filePath', 'file', 'url']],
]

export function toolTitle(name: string, raw: string): string {
  const args = parseArguments(raw)
  const strings = Object.values(args).filter((value): value is string => typeof value === 'string')
  const [, verb, keys] = verbs.find(([pattern]) => pattern.test(name)) ?? [undefined, name, []]
  const subject = keys.map((key) => args[key]).find((value): value is string => typeof value === 'string') ?? strings[0] ?? ''
  const line = subject.trim().split('\n')[0]!.replace(/\s+/g, ' ')
  const short = line.length > 120 ? line.slice(0, 119) + '…' : line
  return short === '' ? verb : verb + ' ' + short
}

function parseArguments(raw: string): Record<string, unknown> {
  try {
    const value: unknown = JSON.parse(raw)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {}
  } catch {
    return {}
  }
}

function prettyArguments(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2)
  } catch {
    return raw.trim()
  }
}
