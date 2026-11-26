import { WorkerCreateSkippedError, type WorkerHandle, type WorkerJob, type WorkerSpawner } from '@super110/core'
import { validateText, type NearBotBridge } from './source.ts'
import { truncateUtf8 } from './worker.ts'
import { errorMessage } from '@super110/core'

function workerTitle(job: WorkerJob): string {
  const fallback = job.originalRequest?.trim() || job.goal.trim()
  const firstSentence = fallback.split(/[。！？!?\n]/u, 1)[0]?.trim()
  const title = (job.title?.trim() || firstSentence || fallback).replace(/\s+/gu, ' ')
  const characters = [...title]
  return characters.length <= 32 ? title : characters.slice(0, 31).join('').trimEnd() + '…'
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
    return this.create(job, job.existingSessionId === undefined)
  }

  private async create(job: WorkerJob, announce: boolean): Promise<WorkerHandle> {
    const signal = new AbortController().signal
    const title = workerTitle(job)
    const taskDescription = truncateUtf8(job.goal.trim(), this.taskByteLimit)
    const task = validateText(job.task, 'Worker task', this.taskByteLimit)
    const requestId = job.requestId ?? job.ticketId
    if (announce) {
      const fallback = /\p{Script=Han}/u.test(job.originalRequest ?? title)
        ? `我会请 Worker 处理这个任务：${title}`
        : `I’ll start a Worker on this task: ${title}`
      const text = job.announcement?.trim()
      const body = text && Buffer.byteLength(text, 'utf8') <= 16_000 ? text : fallback
      try {
        const notice = await this.bridge.post('events', signal, 10_000, {
          type: 'worker.session.announce', botId: this.botId, body, requestId,
        })
        if (notice.status !== 204) await this.bridge.fail(notice, 'Worker Session announcement')
      } catch (error) {
        throw new WorkerCreateSkippedError(errorMessage(error), { cause: error })
      }
    }
    const response = await this.bridge.post('events', signal, 10_000, {
      type: 'worker.session.create', botId: this.botId, title, task, taskDescription, requestId,
      ...(job.commandId === undefined ? {} : { commandId: job.commandId }),
    })
    if (response.status !== 201) await this.bridge.fail(response, 'Worker Session create')
    const { id } = await response.json() as { id?: unknown }
    if (typeof id !== 'string' || id === '') throw new Error('NearBot did not return a Worker Session ID')
    return { sessionId: id, dispose: () => this.interrupt(id) }
  }

  async cancelAttempt(job: WorkerJob, sessionId?: string): Promise<string> {
    const id = sessionId ?? (await this.create(job, false)).sessionId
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
