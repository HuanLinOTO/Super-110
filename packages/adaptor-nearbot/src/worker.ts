import { resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { readPresentableFile, type FileReference } from './present.ts'
import { NearBotBridge, NEARBOT_TEXT_LIMIT, truncateUtf8 } from './source.ts'

type Command = {
  type: 'worker.task' | 'worker.followup' | 'worker.cancel'
  id: string
  leaseId: string
  sessionId: string
  body: string
}

type Outcome = { status: 'completed' | 'failed' | 'blocked'; body: string; milestone?: 'blocked' | 'decision' }
type Step = { kind: 'thought' | 'tool'; title: string; body: string; status: 'completed' | 'failed'; startedAt: number; durationMs: number }
type Milestone = 'progress' | 'pr_opened'
type Run = (
  body: string,
  publish: (text: string) => void,
  signal: AbortSignal,
  step: (step: Step) => void,
  milestone: (milestone: Milestone, text: string) => void,
) => Promise<Outcome>

function parse(raw: unknown): Command {
  const { type, id, leaseId, sessionId, body } = (raw ?? {}) as Record<string, unknown>
  if ((type === 'worker.task' || type === 'worker.followup' || type === 'worker.cancel') &&
    typeof id === 'string' && id && typeof leaseId === 'string' && leaseId &&
    typeof sessionId === 'string' && sessionId && (type === 'worker.cancel' || typeof body === 'string')) {
    return { type, id, leaseId, sessionId, body: typeof body === 'string' ? body : '' }
  }
  throw new Error('Invalid NearBot Worker command')
}

export class NearBotWorker {
  private readonly abort = new AbortController()
  private readonly outcomes = new Map<string, Outcome>()
  private active: {
    command: Command
    abort: AbortController
    done: Promise<void>
    emit: (entry: Record<string, string | number>) => Promise<void>
  } | undefined
  private loop: Promise<void> | undefined

  constructor(
    private readonly bridge: NearBotBridge,
    private readonly sessionId: string,
    private readonly run: Run,
    private readonly warn: (message: string) => void,
  ) {}

  start(): Promise<void> {
    return this.loop ??= this.bridge.pollCommands(this.abort.signal, parse, (command) => this.accept(command), this.warn)
  }

  async stop(): Promise<void> {
    this.abort.abort()
    this.active?.abort.abort()
    await this.loop
    await this.active?.done
  }

  async artifact(name: string, body: string): Promise<void> {
    if (!name.trim() || !body.trim() || Buffer.byteLength(name) > 200 || Buffer.byteLength(body) > NEARBOT_TEXT_LIMIT) {
      throw new Error('Worker artifacts require a name of 1–200 UTF-8 bytes and body of 1–16000 UTF-8 bytes')
    }
    if (this.active === undefined) throw new Error('No active Worker command')
    await this.active.emit({ type: 'worker.session.artifact', name, body })
  }

  async presentFile(path: string, home: string, callSignal?: AbortSignal): Promise<FileReference> {
    if (this.active === undefined) throw new Error('No active Worker command')
    if (path.trim() === '') throw new Error('A file path is required')
    const active = this.active.abort.signal
    const signal = callSignal === undefined ? active : AbortSignal.any([active, callSignal])
    const file = await readPresentableFile(resolve(home, 'worker-workspace', path), home, ['worker-workspace', 'super110/cards'], signal)
    return this.bridge.upload('worker.session.file', { sessionId: this.sessionId }, file, signal)
  }

  private async accept(command: Command): Promise<void> {
    if (command.sessionId !== this.sessionId) throw new Error('NearBot Worker command is for another Session')
    if (this.active?.command.id === command.id) {
      this.active.command.leaseId = command.leaseId
      return
    }
    const cached = this.outcomes.get(command.id)
    if (cached !== undefined) return this.result(command, cached)
    if (command.type === 'worker.cancel') {
      this.active?.abort.abort()
      const outcome = { status: 'failed', body: 'Worker cancelled.' } as const
      this.outcomes.set(command.id, outcome)
      return this.result(command, outcome)
    }
    if (this.active !== undefined) return
    const abort = new AbortController()
    let serial = Promise.resolve()
    let sequence = 0
    const emit = (entry: Record<string, string | number>) => {
      const event = { ...entry, sessionId: this.sessionId, clientId: command.id + ':' + sequence++ }
      const sending = serial.then(() => this.publish(event, abort.signal))
      serial = sending.catch(() => {})
      return sending
    }
    const done = Promise.resolve().then(async () => {
      let outcome: Outcome
      try {
        outcome = await this.run(command.body, (body) => {
          if (body.trim()) void emit({ type: 'worker.session.message', role: 'worker', body: truncateUtf8(body) })
            .catch(() => { if (!abort.signal.aborted) this.warn('Could not publish Worker message') })
        }, abort.signal, (step) => {
          void emit({
            type: 'worker.session.step', kind: step.kind, status: step.status,
            title: truncateUtf8(step.title, 200), body: truncateUtf8(step.body),
            startedAt: new Date(step.startedAt).toISOString(), durationMs: Math.max(0, Math.round(step.durationMs)),
          }).catch(() => { if (!abort.signal.aborted) this.warn('Could not publish Worker step') })
        }, (milestone, body) => {
          void emit({ type: 'worker.session.milestone', milestone, body: truncateUtf8(body) })
            .catch(() => { if (!abort.signal.aborted) this.warn('Could not publish Worker milestone') })
        })
      } catch {
        outcome = { status: 'failed', body: 'Worker turn failed.' }
      }
      await serial
      if (this.abort.signal.aborted || abort.signal.aborted) return
      this.outcomes.set(command.id, outcome)
      await this.result(command, outcome)
    }).catch(() => {
      if (!this.abort.signal.aborted) this.warn('Could not publish Worker result; waiting for re-lease')
    }).finally(() => {
      this.active = undefined
    })
    this.active = { command, abort, done, emit }
  }

  private async publish(event: object, signal: AbortSignal): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      try {
        const response = await this.bridge.post('events', signal, 10_000, event)
        if (response.status !== 201) await this.bridge.fail(response, 'Worker transcript')
        await response.body?.cancel()
        return
      } catch (error) {
        if (attempt >= 2) throw error
        await delay(250 * (attempt + 1), undefined, { signal })
      }
    }
  }

  private async result(command: Command, outcome: Outcome): Promise<void> {
    const response = await this.bridge.post('events', this.abort.signal, 10_000, {
      type: 'worker.session.result', commandId: command.id, leaseId: command.leaseId,
      status: outcome.status, body: truncateUtf8(outcome.body),
      ...(outcome.status === 'blocked' ? { milestone: outcome.milestone ?? 'blocked' } : {}),
    })
    if (response.status !== 204) await this.bridge.fail(response, 'Worker result')
  }
}
