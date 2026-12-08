/**
 * The nightly pass that keeps the impressions true.
 *
 * A person is not a topic: nobody says "remember that I am terse", they say it
 * by leaving after the third long paragraph. So this pass does not look for
 * rules, it looks for *people* — everything a name did and said in the window,
 * gathered per person, handed over once, and written back as one impression per
 * person: the whole of what is believed about them, in a paragraph, keyed by
 * `platform:user_id`.
 *
 * It is registered as a dream task rather than owning a clock, because it needs
 * exactly what a dream has: the collected window, a disposable session, and one
 * write at the end. See `@super110/dreaming`'s task seam.
 *
 * @module @super110/impression/task
 */

import {
  parseChanges,
  parseSender,
  type AppliedChange,
  type DreamTask,
  type DreamTaskBudget,
  type DreamTaskContext,
  type DreamTaskPromptContext,
  type DreamWindow,
} from '@super110/dreaming'
import type { ImpressionStore } from './store.ts'

export interface ImpressionTaskOptions {
  /** The dossiers; asked per call because the memory tree may publish late. */
  readonly store: () => ImpressionStore | undefined
  /** Days since the last pass before a quiet window is still worth reading. */
  readonly idleDays: number
  /** Messages one person needs before a file is worth writing. */
  readonly minEvents: number
  /** How many people one night may write about, busiest first. */
  readonly maxPeople: number
  readonly budget?: DreamTaskBudget
}

/** One person, as the window saw them. */
interface PersonGroup {
  readonly person: string
  readonly name: string
  readonly role: string
  readonly events: readonly { readonly id: string; readonly at: number; readonly text: string }[]
}

/**
 * Build the impression task.
 *
 * @param options - where dossiers live and how much a night may spend on them.
 * @returns the task the dream engine runs after the rule pass.
 */
export function impressionTask(options: ImpressionTaskOptions): DreamTask {
  return {
    id: 'people',
    title: '人物档案',
    ...(options.budget === undefined ? {} : { budget: options.budget }),
    due(facts) {
      // Cheaper than the rule pass on purpose: a person's file is worth a look
      // after one quiet night, because somebody who fell silent is exactly what
      // a dossier is for.
      const reasons: string[] = []
      if (facts.inboxLines > 0) reasons.push(facts.inboxLines + ' 条收件箱')
      if (facts.daysSince >= options.idleDays) {
        reasons.push(
          Number.isFinite(facts.daysSince)
            ? '距上次整理人物 ' + Math.floor(facts.daysSince) + ' 天'
            : '还没整理过人物',
        )
      }
      return reasons
    },
    input(ctx) {
      const groups = groupByPerson(ctx.window, options.minEvents).slice(0, options.maxPeople)
      if (groups.length === 0) return undefined
      return renderTaskInput(ctx, groups, options.store())
    },
    prompt(ctx) {
      return renderTaskPrompt(ctx, options)
    },
    apply(text, ctx) {
      const store = options.store()
      if (store === undefined) return []
      return applyImpressions(parseChanges(text), store, ctx)
    },
  }
}

/**
 * Gather the window per person.
 *
 * Only people appear: a tool result and a fetched page have nobody behind them,
 * and a dossier built out of those would be a dossier about a web page. A
 * person with fewer than `minEvents` messages is skipped — one line in three
 * days is how a passer-by becomes a permanent file.
 *
 * @param window - what happened.
 * @param minEvents - messages one person needs to be worth a file.
 * @returns people, busiest first, with their own events.
 */
function groupByPerson(window: DreamWindow, minEvents: number): PersonGroup[] {
  interface Group {
    person: string
    name: string
    role: string
    events: { id: string; at: number; text: string }[]
  }
  const groups = new Map<string, Group>()
  for (const event of window.events) {
    const sender = parseSender(event.text)
    if (sender === undefined) continue
    const person = (sender.source ?? 'unknown') + ':' + sender.id
    const group = groups.get(person) ?? { person, name: '', role: 'member', events: [] }
    // The newest display name wins: people change nicknames, and the dossier is
    // for whoever answers to the current one.
    if (sender.name !== '') group.name = sender.name
    if (event.role === 'owner') group.role = 'owner'
    group.events.push({ id: event.id, at: event.at, text: event.text })
    groups.set(person, group)
  }
  return [...groups.values()]
    .filter((group) => group.events.length >= minEvents)
    .sort((left, right) => right.events.length - left.events.length)
}

/**
 * What the session reads: one block per person, plus what is already believed.
 *
 * The existing file travels with the window deliberately. A pass that only ever
 * saw new messages would rewrite each dossier as if it were the first time,
 * which is how a person loses everything known about them because they had a
 * quiet week.
 */
function renderTaskInput(ctx: DreamTaskContext, groups: readonly PersonGroup[], store: ImpressionStore | undefined): string {
  const lines: string[] = [
    '# 人物窗口',
    '',
    'from ' + stamp(ctx.since) + ' to ' + stamp(ctx.until) +
      '  ·  ' + groups.length + ' 个人  ·  ' + ctx.window.events.length + ' 条事件' +
      (ctx.window.truncated ? '  ·  **已截断，只保留最近的部分**' : ''),
    '',
  ]
  for (const group of groups) {
    const shown = group.name === '' ? group.person : group.name
    lines.push('## ' + shown + '（' + group.person + '，' + group.role + '）· ' + group.events.length + ' 条', '')
    for (const event of group.events) {
      lines.push('- [' + event.id + '] ' + stamp(event.at) + ' · ' + event.text)
    }
    const existing = store?.query(group.person)[0]
    if (existing !== undefined && existing.impression !== '') {
      lines.push('', '现有印象（在它基础上改写；仍然成立的信息照旧保留）：')
      for (const line of existing.impression.split('\n')) lines.push('> ' + line)
    }
    lines.push('')
  }
  return lines.join('\n')
}

/** The instruction handed to the impression session. */
function renderTaskPrompt(ctx: DreamTaskPromptContext, options: ImpressionTaskOptions): string {
  return [
    '# 记住这些人',
    '',
    '你是' + ctx.botName + '的离线巩固进程。这一轮你不和任何人说话，只做一件事：把窗口里出现的人，',
    '各自整理成一份档案——他是谁、最近在干什么、怎么跟他说话、什么会惹到他。',
    '',
    '- 窗口：' + ctx.inputPath,
    '- 输出：' + ctx.outputPath,
    '- 现有档案目录：' + (options.store()?.root ?? ctx.dir),
    '',
    '先把窗口读完，再动手。窗口里没有的事一律不许写。',
    '',
    '## 记什么',
    '',
    '- **是谁**：他自己说过的身份、职业、在做的项目、所在城市、和群里谁有关系',
    '- **最近在干什么**：这几天在忙什么、卡在哪、做完了什么、遇到什么麻烦',
    '- **说话风格**：句子长短、常用词、爱不爱开玩笑、用不用表情、几点最活跃',
    '- **沟通偏好**：喜欢怎么被回答、明确说过喜欢或讨厌什么',
    '- **什么时候会生气**：他被什么惹到过、纠正过谁、说过「别…」「不要…」',
    '- **他对你的态度**：信任、试探、嫌烦、开玩笑，只在有证据时写',
    '',
    '## 怎么写',
    '',
    '每个值得写的人一块，块头必须是 `## 变更` 加序号：',
    '',
    '```markdown',
    '## 变更 1',
    '',
    'action: add | update | delete',
    'topic: <platform:user_id>（档案的键；和现有档案同名就是重写）',
    'name: <显示名>',
    'evidence: [事件 id, 事件 id, …]',
    '原因：一句话说明这批证据说明了什么',
    '',
    '<这个人的印象，一段话，100–250 字>',
    '```',
    '',
    '- `add`：这个人还没有档案。',
    '- `update`：已有档案的重写。正文写**完整的新印象**，旧印象里仍然成立的部分揉进这段话里。',
    '- `delete`：这个人的档案被这一轮证伪了（认错人、信息全错）。',
    '- 正文是**一段话**，不是清单：不要 `- ` 开头，不要小标题，不要分点。',
    '- 这一段要能让人读完就知道怎么跟他说话——他是个什么样的人、在忙什么、怎么称呼他、什么话别说。',
    '- 这一轮没有值得写的人，就写「本轮无变更」。',
    '',
    '## 硬规则',
    '',
    '| 规则 | 说明 |',
    '|---|---|',
    '| 只写窗口里看得到的事 | 看不到的不补，不猜动机，不替他下结论 |',
    '| 至少 2 条证据 | `evidence` 必须是被记的人自己在窗口里的发言 id |',
    '| 不写凭据 | 密码、token、电话、住址、身份证、私聊内容一律不写 |',
    '| 不写评价 | 「水平不行」「很小气」这类判断不写；写他做了什么、说了什么 |',
    '| 一人一份 | 同一个人在窗口里换过名字，也合成一份；键永远是 platform:user_id，不用名字做键 |',
    '| 由程序落盘 | 你只写这一份变更文件，不直接改 people 目录 |',
    '',
    '做完只回一句：写了几个人。不要解释过程。',
    '',
  ].join('\n')
}

/**
 * Land what the session wrote.
 *
 * Nothing without evidence gets written, and a person on the forget-list never
 * does: those are the two rules a model can be talked out of and code cannot.
 */
function applyImpressions(changes: readonly ReturnType<typeof parseChanges>[number][], store: ImpressionStore, ctx: DreamTaskContext): AppliedChange[] {
  const applied: AppliedChange[] = []
  for (const change of changes) {
    if (change.action === 'delete') {
      const result = store.retire(change.topic, change.reason === '' ? '做梦判定不再成立' : change.reason)
      applied.push({
        action: 'delete',
        topic: change.topic,
        ok: result.ok,
        detail: result.ok ? result.path : result.reason,
      })
      continue
    }
    if (change.evidence.length === 0) {
      applied.push({ action: change.action, topic: change.topic, ok: false, detail: '没有证据' })
      continue
    }
    const existing = store.query(change.topic)[0]
    const result = store.write({
      person: change.topic,
      name: change.name ?? existing?.name ?? '',
      // The body is the impression: one paragraph, replacing the last one whole.
      // Bullets a session wrote anyway are flattened by the store rather than
      // refused — a night's work is worth more than the shape it came in.
      impression: change.body,
      evidence: change.evidence,
      updated: ctx.date,
    })
    applied.push({
      action: change.action,
      topic: change.topic,
      ok: result.ok,
      detail: result.ok ? (result.created ? '新建 ' + result.path : '改写 ' + result.path) : result.reason,
    })
  }
  return applied
}

/** One timestamp, the same way the window printer writes it. */
function stamp(at: number): string {
  return new Date(at).toISOString().replace('T', ' ').slice(0, 19)
}
