import { errorMessage, WorkerCreateSkippedError, type ThreadRef, type WorkerActivity, type WorkerHandle, type WorkerJob, type WorkerQuestionAnswer, type WorkerSpawner } from '@super110/core'
import { NEARBOT_KIND, NEARBOT_TEXT_LIMIT, truncateUtf8, validateText, type NearBotBridge } from './source.ts'

function workerTitle(job: WorkerJob): string {
  const fallback = job.originalRequest?.trim() || job.goal.trim()
  const firstSentence = fallback.split(/[。！？!?\n]/u, 1)[0]?.trim()
  const title = (job.title?.trim() || firstSentence || fallback).replace(/\s+/gu, ' ')
  const characters = [...title]
  return characters.length <= 32 ? title : characters.slice(0, 31).join('').trimEnd() + '…'
}

export class NearBotWorkerSpawner implements WorkerSpawner {
  readonly remote = true
  readonly taskByteLimit = NEARBOT_TEXT_LIMIT

  constructor(
    private readonly bridge: NearBotBridge,
    private readonly botId: string,
    private readonly warn: (message: string) => void,
  ) {}

  async spawn(job: WorkerJob): Promise<WorkerHandle> {
    return this.create(job, job.existingSessionId === undefined)
  }

  private async create(job: WorkerJob, announce: boolean): Promise<WorkerHandle> {
    const title = workerTitle(job)
    const taskDescription = truncateUtf8(job.goal.trim(), this.taskByteLimit)
    const task = validateText(job.task, 'Worker task', this.taskByteLimit)
    const requestId = job.requestId ?? job.ticketId
    if (announce) {
      const fallback = /\p{Script=Han}/u.test(job.originalRequest ?? title)
        ? `我会请 Worker 处理这个任务：${title}`
        : `I’ll start a Worker on this task: ${title}`
      const text = job.announcement?.trim()
      const body = text && Buffer.byteLength(text, 'utf8') <= NEARBOT_TEXT_LIMIT ? text : fallback
      try {
        const notice = await this.bridge.postIdempotent('events', undefined, 15_000, {
          type: 'worker.session.announce', botId: this.botId, body, requestId,
        })
        if (notice.status !== 204) await this.bridge.fail(notice, 'Worker Session announcement')
      } catch (error) {
        throw new WorkerCreateSkippedError(errorMessage(error), { cause: error })
      }
    }
    const response = await this.bridge.postIdempotent('events', undefined, 15_000, {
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

  async send(sessionId: string, body: string, signal: AbortSignal, answer?: WorkerQuestionAnswer): Promise<void> {
    const text = validateText(body, 'Worker follow-up', answer === undefined ? NEARBOT_TEXT_LIMIT : 33_000)
    const response = await this.bridge.post('events', signal, 10_000, {
      type: 'worker.session.followup', sessionId,
      body: answer === undefined ? text : body,
      ...answer,
    })
    if (answer !== undefined && response.status === 409) {
      await response.body?.cancel()
      throw Object.assign(new Error('Worker question is no longer pending'), { code: 'WORKER_QUESTION_UNAVAILABLE' })
    }
    if (!response.ok) await this.bridge.fail(response, 'Worker Session follow-up')
    await response.body?.cancel()
  }

  async askPerson(sessionId: string, resultId: string, body: string, thread: ThreadRef, options: readonly string[] = []): Promise<void> {
    if (thread.source !== NEARBOT_KIND || thread.channel !== 'session' || thread.botId !== this.botId) {
      throw new Error('A NearBot owner conversation is required for Needs you')
    }
    const event = { type: 'worker.session.question', sessionId, resultId, body: validateText(body, 'Worker question') }
    let response = await this.bridge.post('events', undefined, 10_000, options.length === 0 ? event : { ...event, options })
    if (options.length > 0 && response.status === 400) {
      // A Control release without suggested answers rejects the unknown field; the question itself still applies.
      const problem = await response.json().catch(() => undefined) as { error?: string } | undefined
      if (problem?.error !== 'invalid JSON body') throw new Error('NearBot Worker question returned HTTP 400')
      response = await this.bridge.post('events', undefined, 10_000, event)
    }
    if (!response.ok) await this.bridge.fail(response, 'Worker question')
    await response.body?.cancel()
  }

  async peek(sessionId: string, limit: number, signal?: AbortSignal): Promise<WorkerActivity> {
    const response = await this.bridge.post('events', signal, 5_000, {
      type: 'worker.session.peek', botId: this.botId, sessionId, limit,
    })
    if (response.status !== 200) await this.bridge.fail(response, 'Worker Session peek')
    const snapshot = await response.json() as { status?: unknown; steps?: unknown } | null
    if (snapshot === null || (snapshot.status !== 'running' && snapshot.status !== 'completed' && snapshot.status !== 'failed') ||
        !Array.isArray(snapshot.steps) || snapshot.steps.length > limit) {
      throw new Error('Invalid NearBot Worker activity')
    }
    const steps = snapshot.steps.map((step: { title?: unknown; status?: unknown; recordedAt?: unknown } | null): WorkerActivity['steps'][number] => {
      const recordedAt = typeof step?.recordedAt === 'string' ? Date.parse(step.recordedAt) : NaN
      if (step === null || typeof step.title !== 'string' || step.title.length > 200 ||
          (step.status !== 'completed' && step.status !== 'failed') || !Number.isFinite(recordedAt)) {
        throw new Error('Invalid NearBot Worker step')
      }
      return { title: step.title, status: step.status, recordedAt }
    })
    return { running: snapshot.status === 'running', steps }
  }

  async interrupt(sessionId: string): Promise<void> {
    try {
      await this.cancelSession(sessionId)
    } catch (error) {
      this.warn(errorMessage(error))
    }
  }

  private async cancelSession(sessionId: string): Promise<void> {
    const response = await this.bridge.post('events', undefined, 10_000, {
      type: 'worker.session.cancel', sessionId,
    })
    if (response.status === 404 || response.status === 409) {
      await response.body?.cancel()
      return
    }
    if (!response.ok) await this.bridge.fail(response, 'Worker Session cancel')
    await response.body?.cancel()
  }

  async waitIdle(): Promise<boolean> {
    return false
  }
}
