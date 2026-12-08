/**
 * The instruction a dreaming session receives.
 *
 * Everything a dream is allowed to do lives in this text, because a dream is
 * not code — it is one agent, one window, one output file. That is deliberate:
 * the judgement ("is this a rule or a coincidence") is exactly the part that
 * a newer model does better than a newer if-statement, and the part we can
 * review by reading the output file afterwards.
 *
 * @module @super110/dreaming/prompt
 */

/**
 * The heading every change block starts with.
 *
 * Exported because the reader looks for it: the file's shape is this prompt's
 * promise, and a second copy of the string in the reader is exactly how
 * "wrote a change" drifted from "wrote a candidate" for a whole day of
 * production runs that each reported nothing while writing two topics.
 */
export const CHANGE_HEADING = '## 变更'

export interface DreamPromptOptions {
  /** Absolute path of the rendered window. */
  readonly inputPath: string
  /** Absolute path the dream writes its candidates to. */
  readonly outputPath: string
  /** Directory holding the live topic files, so a dream can see what it already knows. */
  readonly topicsDir: string
  /** Absolute path of the tombstone list. */
  readonly tombstonesPath: string
  /** Local date, used only for prose. */
  readonly date: string
  /** Owner entries, so the dream can tell whose word counts. */
  readonly owners: readonly string[]
  /** What the bot calls itself, so the dream is introduced as the same character. */
  readonly botName: string
}

/**
 * Build the dreaming instruction.
 *
 * @param options - paths and the owner list.
 * @returns the prompt handed to the dreaming session.
 */
export function renderDreamPrompt(options: DreamPromptOptions): string {
  return [
    '# 做梦',
    '',
    '你是' + options.botName + '的离线巩固进程。这一次你不和任何人说话，只做一件事：把过去这段时间里发生的事，',
    '提炼成**下次遇到同样情形时能照着做的一条指令**，写成候选交给人过目。',
    '',
    '窗口已经导出好了：`' + options.inputPath + '`',
    '先把这份窗口读完，再动手。窗口里没有的事，一律不许记——你不能凭印象补充。',
    '',
    '## 输入',
    '',
    '- 窗口文件：`' + options.inputPath + '`（每条记录一行，方括号里是它的事件 id）',
    '- 现有记忆：`' + options.topicsDir + '`（已经知道的，先看一眼，别重复造）',
    '- 墓碑：`' + options.tombstonesPath + '`（主人要求忘掉的，命中就跳过，不要复活）',
    '- 主人 uid：' + options.owners.join('、'),
    '',
    '## 你要走的五步',
    '',
    '### 1. 分级',
    '',
    '窗口里每条记录都标了发送者角色：`owner` / `member` / `tool` / `web` / `unknown`。',
    '',
    '- **强信号**：owner 明确纠正或拒绝、owner 说「记住」、票据以 failed 结束且后来修好了',
    '- **中信号**：同一种做法在**同一个作用域内**重复 ≥3 次且跨 ≥2 天',
    '- **弱信号**：其余全部。弱信号只能当佐证，不能单独构成一条候选',
    '',
    '不要为了凑数去挖弱信号。这一轮一条都不值得记，就交一份空的候选，这是允许的、也是常见的。',
    '',
    '### 2. 聚成主题',
    '',
    '按「这件事是关于什么」分，不按时间分。一个主题一条候选，用**一个名词短语**命名',
    '（例：`群里发长文被纠正`、`GitHub issue 的回复格式`）。命名不出来的，丢掉。',
    '',
    '### 3. 写成一条带触发条件的指令',
    '',
    '只有这一种格式能用：',
    '',
    '```',
    '当 <可观察的触发条件> 时，<祈使句动作>',
    '```',
    '',
    '三种必须拒绝的写法：',
    '',
    '- 「要简洁一点」——没有触发条件，任务 agent 永远不知道该什么时候加载它',
    '- 「如果那个文件是 6,922 字节」——key 在不可泛化的细节上，新任务永远不触发',
    '- 「8 月 3 号我发太长被骂了一次」——这是经历，不是指令',
    '',
    '能过的是这样：',
    '',
    '- 「当同一个群里同一个人连续两次说『太长了』，下一条回复压到 15 字以内」',
    '- 「当回复会超过 3 行，先用 md2img 转成图再发」',
    '',
    '**写不出触发条件的，直接丢掉。** 宁可少一条，不要留一条永远不会被加载的。',
    '',
    '### 4. 复核已有条目',
    '',
    '看 `' + options.topicsDir + '` 里已有的条目：有没有哪一条，被窗口里的事件**证伪**了？',
    '有就写一条修正候选，指明旧条目的文件名和错在哪。只从新事件生成是漏掉一半价值。',
    '',
    '### 5. 写出变更',
    '',
    '写进 `' + options.outputPath + '`。你写的不是提案，是**这一轮要落地的变更**——一个叫 apply 的程序会',
    '照着它改记忆文件，改完把每一条的结果记进当天的变更日志。所以格式必须严格，写不出 action 或 topic',
    '的那一块会被整块丢掉（猜它该落到哪个文件，比丢掉更糟）。',
    '',
    '```markdown',
    CHANGE_HEADING + ' 1',
    '',
    'action: add | update | delete',
    'topic: <名词短语，和现有条目的名字一模一样才会改写它>',
    'scope: thread | platform | global',
    'thread: <具体会话，scope=thread 时必填>',
    'evidence: [事件 id, 事件 id, …]',
    '原因：一句话（几条证据、跨几天、为什么能泛化）',
    '',
    '当 …… 时，……',
    '```',
    '',
    '- `add`：新主题，正文是那条指令。',
    '- `update`：主题名写现有条目用的那个名字，正文是改写后的完整指令（不是差异）。旧正文会被替换。',
    '- `delete`：那个主题被这一轮的事件证伪了。不需要正文；文件不会删，只是从索引里摘掉、标成 superseded。',
    '',
    '没有变更就写「本轮无变更」。一条都不值得记是常见的、也是允许的。',
    '',
    '## 硬规则',
    '',
    '| 规则 | 说明 |',
    '|---|---|',
    '| 证据门槛 | `source: user_stated` 至少 1 条；`source: inferred` 至少 3 条且跨 ≥2 天 |',
    '| 信任门 | `kind: rule` 或 `flow` 必须至少 1 条 `owner` 证据，否则删掉这条候选 |',
    '| 工具与网页 | `tool` / `web` 的记录只能当佐证，不能单独构成证据 |',
    '| 作用域 | 默认 `thread`；写成 `platform` 或 `global` 要在理由里说明为什么跨群也成立 |',
    '| 墓碑 | 候选命中墓碑里的任何一条，丢弃 |',
    '| 不编造 | 每条 evidence 必须是窗口里真实出现过的 id |',
    '| 变更由程序执行 | 你**只写这一份变更文件**，不直接碰 topics/、不碰 MEMORY.md——落盘、索引、墓碑检查都在 apply 里 |',
    '',
    '## 交付前自检',
    '',
    '1. 每条候选的第一句是不是「当……时，……」？不是就改或丢。',
    '2. 每条 evidence id 在窗口里搜得到吗？搜不到就删。',
    '3. 有没有哪条候选其实是回忆（"发生过 X"）而不是指令（"下次遇到 X 就 Y"）？有就丢。',
    '',
    '做完只回一句：交了几条变更。不要解释过程。',
    '',
  ].join('\n')
}
