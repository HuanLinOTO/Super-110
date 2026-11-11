/**
 * `super110_recall` — the model asking its own memory for details.
 *
 * Recall is a tool rather than a pushed context for one measured reason: pushing
 * the whole library into every message is what sends stale entries into a reply
 * and makes them worse than no memory at all (§5). What is pushed is a pointer
 * (`hint`); the text is fetched here, by the model, at the moment it wants it.
 *
 * @module @super110/memory/tool
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { MemoryStore } from './store.ts'

export function recallTool(store: MemoryStore) {
  return defineTool({
    name: 'super110_recall',
    description:
      '查长期记忆：返回最相关条目的主题、一句话摘要、状态、最后确认时间、证据 id 和文件路径。命中的条目恰好一条且已生效时连正文一起返回；两条以上只给元信息，读 path 里的文件看正文。问「上次/之前/现在还…吗」这类时态问题前先查这里，并据 evidence 的 id 回机器记录核对。',
    parameters: {
      query: { type: 'string', required: true, description: '想回忆什么，用自己的话写；中文整句也可以。' },
      thread: {
        type: 'string',
        description:
          '可选。当前会话地址（platform:instance:channel:channel_id）。填了就不会把别的会话的专属记忆当成这个会话的。',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const query = (args.query ?? '').trim()
      if (query === '') {
        return { ok: false, reason: 'empty-query', message: 'query 不能为空。' } as unknown as JsonValue
      }
      const hits = store.recall(query, args.thread)
      if (hits.length === 0) {
        return { ok: true, hits, message: '长期记忆里没有相关条目。' } as unknown as JsonValue
      }
      return { ok: true, hits } as unknown as JsonValue
    },
  })
}
