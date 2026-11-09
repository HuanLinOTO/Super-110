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

export interface ForwardToolOptions {
  /** Expand one chat record, or `'unreadable'` when the source cannot. */
  readonly read: (thread: ThreadRef, forwardId: string) => Promise<readonly HistoryEntry[] | 'unreadable'>
  readonly currentThread: () => ThreadRef | undefined
  readonly resolveThread: (hint: string) => ThreadRef | undefined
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

/**
 * `super110_forward` — open a merged-forward chat record.
 *
 * A forward arrives as one opaque element, so the message itself says nothing
 * but "[合并转发 id=…]". Someone pasting a whole conversation into the group
 * is a common way to say "read this", and until it can be opened the bot is
 * looking at a closed envelope.
 *
 * @param options - the read side and where a read goes by default.
 * @returns the tool definition.
 */
export function forwardTool(options: ForwardToolOptions) {
  return defineTool({
    name: 'super110_forward',
    description:
      '展开一条合并转发的聊天记录。消息里出现 [合并转发 id=…] 时，用那个 id 把里面的内容读出来。只读，不发送。',
    parameters: {
      id: { type: 'string', required: true, description: '合并转发的 id，取自 [合并转发 id=…] 占位符。' },
      to: { type: 'string', description: '可选。哪个会话，省略表示最近说话的地方。' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const forwardId = String(args.id ?? '').trim()
      if (forwardId === '') return { ok: false, reason: 'empty-id', message: 'id 不能为空。' }
      const thread = args.to === undefined ? options.currentThread() : options.resolveThread(args.to)
      if (thread === undefined) {
        return { ok: false, reason: 'no-thread', message: '找不到这个会话，没法展开。' }
      }
      const rows = await options.read(thread, forwardId)
      if (rows === 'unreadable') {
        return { ok: false, reason: 'unreadable', message: '这个平台不给我展开合并转发。' }
      }
      if (rows.length === 0) {
        return { ok: false, reason: 'empty', message: '这条合并转发里没有内容，或者已经取不到了。' }
      }
      return { ok: true, count: rows.length, lines: rows.map(lineOf) }
    },
  })
}
