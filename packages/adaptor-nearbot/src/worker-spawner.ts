import type { WorkerHandle, WorkerJob, WorkerSpawner } from '@super110/core'
import { validateText, type NearBotBridge } from './source.ts'

function titleOf(goal: string): string {
  let title = ''
  for (const char of goal) {
    if (Buffer.byteLength(title + char, 'utf8') > 200) break
    title += char
  }
  return title
}

export class NearBotWorkerSpawner implements WorkerSpawner {
  readonly remote = true
  readonly taskByteLimit = 16_000

  constructor(
    private readonly bridge: NearBotBridge,
    private readonly botId: string,
    private readonly warn: (message: string) => void,
  ) {}

  async spawn(job: WorkerJob): Promise<WorkerHandle> {
    const response = await this.bridge.post('events', new AbortController().signal, 10_000, {
      type: 'worker.session.create', botId: this.botId, title: titleOf(job.goal),
      task: validateText(job.task, 'Worker task', this.taskByteLimit), requestId: job.requestId ?? job.ticketId,
    })
    if (response.status !== 201) await this.bridge.fail(response, 'Worker Session create')
    const { id } = await response.json() as { id?: unknown }
    if (typeof id !== 'string' || id === '') throw new Error('NearBot did not return a Worker Session ID')
    return { sessionId: id, dispose: () => this.interrupt(id) }
  }

  async cancelAttempt(job: WorkerJob, sessionId?: string): Promise<string> {
    const id = sessionId ?? (await this.spawn(job)).sessionId
    await this.cancelSession(id)
    return id
  }

  async send(sessionId: string, body: string, signal: AbortSignal): Promise<void> {
    const response = await this.bridge.post('events', signal, 10_000, {
      type: 'worker.session.followup', sessionId, body: validateText(body, 'Worker follow-up', 16_000),
    })
    if (!response.ok) await this.bridge.fail(response, 'Worker Session follow-up')
    await response.body?.cancel()
  }

  async interrupt(sessionId: string): Promise<void> {
    try {
      await this.cancelSession(sessionId)
    } catch (error) {
      this.warn(error instanceof Error ? error.message : 'NearBot Worker Session cancel failed')
    }
  }

  private async cancelSession(sessionId: string): Promise<void> {
    const response = await this.bridge.post('events', new AbortController().signal, 10_000, {
      type: 'worker.session.cancel', sessionId,
    })
    if (!response.ok) await this.bridge.fail(response, 'Worker Session cancel')
    await response.body?.cancel()
  }

  async waitIdle(): Promise<boolean> {
    return false
  }
}
