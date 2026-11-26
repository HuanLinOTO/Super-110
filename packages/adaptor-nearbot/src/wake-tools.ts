import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { NEARBOT_KIND, NearBotSource, type WakeAction } from './source.ts'

type ToolSpec = {
  name: string
  action: WakeAction
  description: string
  parameters?: Record<string, { type: 'string'; required?: true; description: string }>
  data?: object
}

const promiseId = { type: 'string', required: true, description: 'The recorded promise ID.' } as const
const dueAt = { type: 'string', required: true, description: 'RFC 3339 deadline with timezone, e.g. 2026-11-27T09:00:00+08:00.' } as const

const tools: ToolSpec[] = [
  {
    name: 'promise', action: 'promise.create',
    description: 'Record a concrete commitment made to the user in this NearBot chat. NearBot will wake you at the deadline and if the linked Worker finishes.',
    parameters: {
      outcome: { type: 'string', required: true, description: 'The outcome you promised to report back to the user.' },
      dueAt,
      workerSessionId: { type: 'string', description: 'Optional NearBot Worker session ID (worker_session from dispatch/status), not the ticket ID.' },
    },
  },
  {
    name: 'close_promise', action: 'promise.update',
    description: 'Close a promise once fulfilled or explicitly canceled; this does not send a reply.',
    parameters: { id: promiseId }, data: { closed: true },
  },
  {
    name: 'redate_promise', action: 'promise.update',
    description: 'Set a new deadline for an open promise.',
    parameters: { id: promiseId, dueAt },
  },
  {
    name: 'list_promises', action: 'promise.list',
    description: 'List this NearBot’s recorded promises, including deadlines and closure.',
  },
  {
    name: 'create_schedule', action: 'schedule.create',
    description: 'Schedule a recurring NearBot wake to run a user-requested task and report back in this chat.',
    parameters: {
      kind: { type: 'string', required: true, description: 'Either cron or interval.' },
      expression: { type: 'string', required: true, description: 'Five-field cron in UTC (e.g. 0 9 * * 1-5) or a duration (e.g. 30m or 24h).' },
      prompt: { type: 'string', required: true, description: 'A standalone description of the work to run on each wake.' },
    },
  },
  {
    name: 'list_schedules', action: 'schedule.list',
    description: 'List this NearBot’s recurring schedules and their next run times.',
  },
  {
    name: 'delete_schedule', action: 'schedule.delete',
    description: 'Delete a recurring schedule and stop future wakes for it.',
    parameters: { id: { type: 'string', required: true, description: 'The schedule ID.' } },
  },
]

export function registerWakeTools(ctx: Context): void {
  for (const { name, action, description, parameters = {}, data } of tools) {
    ctx.effect(() => ctx.tools.register(defineTool({
      name: `super110_nearbot_${name}`,
      description,
      parameters,
      output: {
        schema: { type: 'json' },
        render: (_args, output) => [{ type: 'text', text: JSON.stringify(output) }],
      },
      async execute(args, exec) {
        const source = ctx.super110.sourceForSession(String(exec?.agent?.id ?? ''), NEARBOT_KIND, {
          requireCurrentTurn: true, channel: 'session', allowRepliedTurn: action === 'promise.update',
        })
        if (!(source instanceof NearBotSource)) return { ok: false, message: 'A current NearBot user chat is required.' }
        try {
          return { ok: true, result: await source.manageWake(action, { ...args, ...data }, exec?.signal) }
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : 'NearBot wake management failed.' }
        }
      },
    })))
  }
}
