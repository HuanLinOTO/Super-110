/**
 * `super110_impression` — what the bot knows about one person.
 *
 * A tool rather than a pushed block for the same measured reason recall is:
 * injecting impressions into every turn would put somebody's file in front of a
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
 * Build the read-only impression tool.
 *
 * The store arrives as a function: which Bot a call belongs to is decided at
 * call time, and a store captured here would answer for whichever Bot happened
 * to be mounted first.
 */
export function impressionTool(store: () => ImpressionStore | undefined) {
  return defineTool({
    name: 'super110_impression',
    description:
      '查某人在你这里的印象：他是谁、最近在干什么、怎么跟他说话、什么会惹到他。一人一段话，' +
      '附上支撑它的事件 id；同名的人会有多条，按 person（platform:user_id）区分。' +
      '没有档案就直说没有，不要凭这段对话现编。',
    parameters: {
      who: {
        type: 'string',
        required: true,
        description: 'platform:user_id（如 onebot:10001），或单独的 uid、显示名。',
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
      const people = dossiers.query(who)
      if (people.length === 0) {
        return { ok: true, people: [], message: '没有这个人的档案。' } as unknown as JsonValue
      }
      return { ok: true, people } as unknown as JsonValue
    },
  })
}
