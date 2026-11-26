import { mkdir } from 'node:fs/promises'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { reportTool } from '../tools/report.ts'
import { defaultRoute } from './default-route.ts'
import { type WorkerStep, WorkerSteps } from './worker-steps.ts'

const WORKER_PRESET = 'super110-worker'

export class StandaloneWorkerAgent {
  private readonly sessionId: SessionId
  private handle: AgentHandle | undefined
  private turn: {
    blocked?: string
    failed?: true
    publish: (text: string) => void
    steps: WorkerSteps
    streamed: Set<string>
  } | undefined

  constructor(
    private readonly ctx: Context,
    sessionId: string,
    private readonly cwd: string,
    private readonly setupTools?: (ctx: Context) => void,
  ) {
    this.sessionId = brandString<SessionId>(sessionId)
  }

  async run(body: string, publish: (text: string) => void, signal: AbortSignal, step: (step: WorkerStep) => void = () => {}) {
    const { agent } = await this.open()
    const turn: NonNullable<StandaloneWorkerAgent['turn']> = { publish, steps: new WorkerSteps(step), streamed: new Set() }
    this.turn = turn
    const before = new Set(agent.session.deriveMessages().map(({ id }) => id))
    const cancel = () => agent.cancel({ kind: 'user' })
    signal.addEventListener('abort', cancel, { once: true })
    try {
      signal.throwIfAborted()
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: body }],
        source: { kind: 'super110', form: 'notice', sourceKind: 'nearbot', summary: 'NearBot Worker command' },
      }))
      await agent.whenIdle()
      signal.throwIfAborted()
      const messages = agent.session.deriveMessages().filter((message) => message.role === 'assistant' && !before.has(message.id))
      for (const message of messages.slice(0, -1)) {
        const text = message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('').trim()
        if (text !== '' && !turn.streamed.has(message.id)) publish(text)
      }
      if (turn.failed) return { status: 'failed', body: 'Worker turn failed.' } as const
      if (turn.blocked !== undefined) return { status: 'blocked', body: turn.blocked } as const
      const final = messages.at(-1)?.content
      const text = final?.flatMap((part) => part.type === 'text' ? [part.text] : []).join('').trim()
      if (!text || final?.some((part) => part.type === 'tool-call')) {
        return { status: 'failed', body: 'Worker ended without a final report.' } as const
      }
      return { status: 'completed', body: text } as const
    } finally {
      this.turn = undefined
      signal.removeEventListener('abort', cancel)
    }
  }

  async dispose(): Promise<void> {
    await this.handle?.dispose()
  }

  private async open(): Promise<AgentHandle> {
    if (this.handle !== undefined) return this.handle
    await mkdir(this.cwd, { recursive: true, mode: 0o700 })
    const agentOptions = defaultRoute(this.ctx) ?? {}
    const setup = async (scope: Context) => {
      await this.ctx.agentPresets.mount(scope, WORKER_PRESET)
      scope.tools.register(reportTool({
        reportFromWorker: ({ sessionId, text, needReply }) => {
          if (sessionId !== this.sessionId || this.turn === undefined) return { ok: false, reason: 'no-ticket' }
          if (needReply) this.turn.blocked = text
          else this.turn.publish(text)
          return { ok: true, ticketId: sessionId, kind: needReply ? 'blocked' : 'progress' }
        },
      }))
      scope.on('agent/error', () => {
        if (this.turn !== undefined) this.turn.failed = true
      })
      scope.on('session/event', (session, event) => {
        if (session.id === this.sessionId) this.turn?.steps.observe(event)
      })
      scope.on('agent/assistant-stream', ({ agent, frame }) => {
        const turn = this.turn
        if (turn === undefined || frame.type !== 'end' || frame.outcome.kind !== 'committed' ||
            frame.outcome.eventType !== 'assistant/message') return
        const message = agent.session.deriveMessages().at(-1)
        if (message?.role !== 'assistant' || turn.streamed.has(message.id)) return
        if (!message.content.some((part) => part.type === 'tool-call')) return
        const text = message.content.flatMap((part) => part.type === 'text' ? [part.text] : []).join('').trim()
        if (text !== '') turn.publish(text)
        turn.streamed.add(message.id)
      })
      this.setupTools?.(scope)
    }
    try {
      this.handle = await this.ctx.agents.resume({ resumeSessionId: this.sessionId, agentOptions, setup })
    } catch {
      this.handle = await this.ctx.agents.create({
        sessionId: this.sessionId,
        agentOptions,
        meta: { cwd: this.cwd, agentPreset: WORKER_PRESET },
        setup,
      })
    }
    this.ctx.permissionPresets.set(this.handle.agent.session, 'workspace-write')
    return this.handle
  }
}
