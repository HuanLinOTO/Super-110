/**
 * `super110_history` — read back what was said before this message.
 *
 * The lead-up that rides along with a wake-up is bounded on purpose: it is a
 * hint, not an archive. This is the archive, on request. "What did they say
 * five minutes ago" is a question only the model can decide to ask, and
 * answering it proactively would put a group's backlog in every prompt.
 *
 * Read-only by construction: this tool returns text and nothing else, so it
 * cannot be the thing that leaks a conversation into another one.
 *
 * @module @super110/core/tools/history
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ThreadRef } from '../domain/model.ts'
import type { HistoryEntry } from '../source/contract.ts'

export interface HistoryToolOptions {
  /** Read one conversation's recent messages, or `'unreadable'` when the source cannot. */
  readonly read: (thread: ThreadRef, count: number) => Promise<readonly HistoryEntry[] | 'unreadable'>
  /** Where a read goes when no target is named. */
  readonly currentThread: () => ThreadRef | undefined
  /** Resolve a `to` hint the same way a reply does. */
  readonly resolveThread: (hint: string) => ThreadRef | undefined
  /** How many rows a caller gets when it does not say. */
  readonly defaultCount: number
  /** Hard ceiling, so one call cannot become a whole backlog. */
  readonly maxCount: number
}

/** One row as the model reads it: who, then what. */
function lineOf(entry: HistoryEntry): string {
  return `${entry.sender.name}(${entry.sender.id}): ${entry.text.replace(/\s+/g, ' ').trim()}`
}

export function historyTool(options: HistoryToolOptions) {
  return defineTool({
    name: 'super110_history',
    description:
      '翻这个会话之前的聊天记录：刚才谁说了什么、在你被叫醒之前的那几句。只读，不发送。要更多上下文时用它，不要凭猜测接话。',
    parameters: {
      to: { type: 'string', description: '可选。哪个会话：channel:channel_id 或裸 id。省略表示最近说话的地方。' },
      count: { type: 'number', description: `可选。要多少条，默认 ${options.defaultCount}，最多 ${options.maxCount}。` },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const thread = args.to === undefined ? options.currentThread() : options.resolveThread(args.to)
      if (thread === undefined) {
        return {
          ok: false,
          reason: 'no-thread',
          message: args.to === undefined ? '还没有任何会话，无从翻起。' : `to="${args.to}" 不是我认识的一个会话。`,
        }
      }
      const asked = Number(args.count ?? options.defaultCount)
      const count = Number.isFinite(asked)
        ? Math.min(Math.max(Math.trunc(asked), 1), options.maxCount)
        : options.defaultCount
      const recent = await options.read(thread, count)
      if (recent === 'unreadable') {
        return { ok: false, reason: 'unreadable', message: '这个平台不给我翻聊天记录。' }
      }
      return {
        ok: true,
        thread: `${thread.channel}:${thread.channelId}`,
        count: recent.length,
        lines: recent.map(lineOf),
      }
    },
  })
}
