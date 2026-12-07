/**
 * `super110_impression` — what the bot knows about one person.
 *
 * A tool rather than a pushed block for the same measured reason recall is:
 * injecting dossiers into every turn would put somebody's file in front of a
 * conversation that is not about them. What the model gets is the ability to
 * look when a message is actually from somebody it should recognise.
 *
 * Read-only by construction — the parameters have no write path at all. A claim
 * about a person is made at night, from evidence, by the dreaming pass; a
 * conversation in progress is the worst possible judge of what is durably true
 * about somebody.
 *
 * @module @super110/impression/tool
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ImpressionStore } from './store.ts'

/**
 * Build the read-only dossier tool.
 *
 * The store arrives as a function: which Bot a call belongs to is decided at
 * call time, and a store captured here would answer for whichever Bot happened
 * to be mounted first.
 */
export function impressionTool(store: () => ImpressionStore | undefined) {
  return defineTool({
    name: 'super110_impression',
    description:
      '查某个人的印象档案：这人是谁、最近在干什么、怎么跟他说话、什么会惹到他。返回条目和证据 id，' +
      '命中的条目可以有多条（同名的人），按 person 区分。没有档案就直说没有，不要凭这段对话现编。',
    parameters: {
      who: {
        type: 'string',
        required: true,
        description: 'uid、显示名，或 source:uid（如 onebot:10001）。',
      },
      thread: {
        type: 'string',
        description: '可选。当前会话地址；填了会一并带出只属于这个会话的档案。',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const who = (args.who ?? '').trim()
      if (who === '') {
        return { ok: false, reason: 'empty-who', message: 'who 不能为空。' } as unknown as JsonValue
      }
      const dossiers = store()
      if (dossiers === undefined) {
        return { ok: false, reason: 'no-store', message: '这个部署没有印象档案。' } as unknown as JsonValue
      }
      const people = dossiers.query(who, args.thread)
      if (people.length === 0) {
        return { ok: true, people: [], message: '没有这个人的档案。' } as unknown as JsonValue
      }
      return { ok: true, people } as unknown as JsonValue
    },
  })
}
