# Worker ↔ Super 双向通信 实施计划

> **For agentic workers:** 按任务顺序执行，每个任务自带 TDD 循环与提交点。步骤用 `- [ ]` 勾选跟踪。

**Goal:** 下属代理能在干活途中向 Super 说话、Super 能往运行中的下属投递话，并给 Super 一个「下属现在在干什么」的观察工具。

**Architecture:** 三个内核工具，复用两条既有通道。worker 侧 `super110_report` **全局注册**（worker 天然继承，router 的白名单边界自动挡掉）；Super 侧 `super110_tell` / `super110_peek` 注册在常驻会话的 agentCtx 上（与现有 `super110_*` 同一处）。投递走 `WorkerSpawner.send` → `ctx.subagents.sendMessage`，唤醒走 `Orchestrator.notify`，观察走 `ctx.sessionQuery.listEvents` + `readEvent`。

**Tech Stack:** TypeScript、cordis、dsh 0.2.2-rc.1、vitest、Schemastery（本次不新增配置字段）。

**Spec:** 用户需求一句话（「worker 与 super 之间的通信，外加一个工具让模型总结 worker 正在干什么反馈给 super」）。本文件的「设计依据」与「决策记录」两章即规格。

## Global Constraints

- **零源码 patch**：只改本仓 `packages/*`，不碰 DSH checkout。
- **四件套**：`pnpm typecheck` / `pnpm test` / `pnpm build` / `pnpm check` 必须绿。
- **不导出 default**：本次只加纯函数与工具工厂。
- **依赖成对**：新增 DSH 包必须同时进 `peerDependencies` + `devDependencies` + `peerDependenciesMeta.optional: true`，版本写 `^0.2.2-rc.1`。
- **工具命名**：面向模型的工具一律 `super110_*`。
- **不加配置项**：没有任何「两次部署会不同」的值需要配置。
- **本地真机只用 `.dsh-dev/`**，绝不碰操作员的 `~/.dsh`。
- **一次功能一次提交**：每个任务末尾一个 commit。

## 设计依据（执行者不必重新调研的四条事实）

1. **工具执行上下文能认出调用者。** `dsh-tools` 的 `ToolRunContext`（即 `exec`）带 `agent?: Agent`，由 agent loop 填。worker 侧工具用 `String(exec.agent.id)` 就拿到自己的 session id；`dsh-tool-subagent-control` 的 `list_agents` 就是这种写法（`exec.agent` 为空时直接抛错）。
2. **相邻 Agent 之间已有消息原语。** `ctx.subagents.sendMessage(sender, targetId, content, { signal })`：`targetId` 可以是 sender 的**直接子级或直接父级**。Super→worker 的代码路径已经存在（`SubagentSpawner.send`），只是没有任何地方调用它。
3. **worker 的会话日志可读。** `ctx.sessionQuery.listEvents(sessionId)` 给升序事件元数据（含 `seq`），`ctx.sessionQuery.readEvent({ sessionId, seq, before })` 给一段带完整事件的窗口；`extractSessionEventText(event)`（`@deepseek-ai/dsh-session-query` 导出）把一条事件抽成语义文本。core 里已有 `workerProgress()` 用 `observeSession` 的 cursor 做同一件事，只是没读内容。
4. **全局注册即 worker 可达。** `applySupervisorBoundary()` 在常驻会话 setup 时枚举**全局层**工具并 `tools.restrict({ deny })` 掉 `SUPERVISOR_ALLOW` 之外的一切。一个全局注册的工具因此 worker 无配置继承、Super 默认看不见——正是 `AGENTS.md`「工具放哪一层」要求的内核工具形态，不需要 per-session 注册缝。

## 决策记录

- **为什么不用 DSH 自带的 `send_message` 让 worker 直接喊 Super：** worker 不知道 Super 的 session id（任务文本里没有，也不该有），而且走原语只进 Super 的 inbox，**票据板上不留痕**——`super110_status`、面板、【正在进行的活】全都看不到，重启后也没了。内核工具一次同时做落账与投递。
- **worker 汇报为什么复用 `blocked` 而不新增 report kind：** `reportKindSchema` 是持久化 schema，加值等于给已存票据做迁移；`blocked` 在这套语义里已经是「停下来等人」，也是 `super110_wait` 认的 settled 档，正好是 need_reply 要的意思。`questioned` 字段不动——它专指「worker 通过 `ctx.userQuestions` 问了真人」。
- **两种汇报都唤醒 Super：** 一开始的写法是「普通汇报只落票据板」，那是错的——Super 是这套系统里唯一会说话、也是唯一会处理信息的一环，没人叫醒它，worker 中途说的话就等于没说过。所以两条都走 `notify`（排队开一轮，正在忙就等这一轮结束）。唤醒不等于必须回话：`remindUnansweredTurn` 只由**真人消息** arm，`notify` 不 arm，被叫醒的一轮不说一句话也不会被追着问。区别只在 `kind` 与文案：`progress` 明说「不必回话，只有用户该知道的事才 `super110_reply`」，`blocked` 明说「我停下等你」。刷屏风险靠**给模型的话**约束（工具描述写「只在你确实带来新信息时用」），不新增节流配置。
- **peek 为什么读日志而不是问 worker：** 卡在一条长命令里的 worker 收不到问话，等它下次到 step boundary 可能已经几分钟；日志一直是最新的。
- **peek 为什么把原始行交给 Super 的模型去总结、而不是另起一次 LLM 调用：** Super 就是那个模型，它已经在上下文里；多一次调用多一份延迟、费用与一处会漂移的 prompt。工具只负责**裁剪证据**（条数、每条长度），总结是它的本职。
- **`super110_report` 进 deny 名单是特性不是副作用：** `forbiddenTools` 会把它写进 Super 的 prompt（「它们有而你没有的是：…」），正好把「你没长嘴，下属有」说清。

## 文件结构

| 文件 | 动作 | 职责 |
|---|---|---|
| `packages/core/src/dispatch/tickets.ts` | 改 | `ofWorker(sessionId)`：worker 会话 → 它的 open 票据 |
| `packages/core/src/dispatch/dispatcher.ts` | 改 | `tell(id, message)`：把一句话投给这张票的活 worker |
| `packages/core/src/tools/report.ts` | 新建 | `super110_report`（worker 侧） |
| `packages/core/src/tools/tell.ts` | 新建 | `super110_tell`（Super 侧） |
| `packages/core/src/tools/peek.ts` | 新建 | `super110_peek`（Super 侧） |
| `packages/core/src/service.ts` | 改 | `reportFromWorker` / `tellWorker` / `peekWorker`；installTools 注册 tell+peek；apply 里全局注册 report；`situationalContext` 末句 |
| `packages/core/src/index.ts` | 改 | 导出三个新工具模块；`inject` 加 `tools` |
| `packages/core/package.json` | 改 | 加 `@deepseek-ai/dsh-session-query`（peer + dev + meta） |
| `packages/worker-prompt/src/index.ts` | 改 | 第 8 条改成「要人拍板就 `super110_report`」，并压缩第 2 条腾出字符预算 |
| `packages/worker-prompt/tests/prompt.spec.ts` | 改 | 跟断言对齐（长度上限 560 是硬断言） |
| `docs/architecture.md` / `docs/STATUS.md` | 改 | 工具表与状态行 |

测试文件：`packages/core/tests/report-tool.spec.ts`、`tell-tool.spec.ts`、`peek-tool.spec.ts`，另在 `tickets.spec.ts` / `supervisor.spec.ts` / `situational-context.spec.ts` 各加断言。

---

### Task 1: 按 worker 会话反查票据

**Files:**
- Modify: `packages/core/src/dispatch/tickets.ts`
- Test: `packages/core/tests/tickets.spec.ts`

**Interfaces:**
- Produces: `TicketBoard.ofWorker(sessionId: string): Ticket | undefined` —— Task 2 用它把 `exec.agent.id` 变成票。

- [ ] **Step 1: 写失败测试**

在 `packages/core/tests/tickets.spec.ts` 末尾追加（沿用该文件已有的 `draft()` 构造器；没有就照 `wait-tool.spec.ts` 顶部那两个定义抄一份）：

```ts
describe('ofWorker', () => {
  it('finds the open ticket whose worker is this session', () => {
    const board = new TicketBoard()
    const ticket = board.create(draft({ workerSessionId: 'w-1' }), 1)
    expect(board.ofWorker('w-1')?.id).toBe(ticket.id)
  })

  it('ignores an ended ticket, because a finished worker may not report', () => {
    const board = new TicketBoard()
    const ticket = board.create(draft({ workerSessionId: 'w-1' }), 1)
    board.end(ticket.id, 'person', 'done', 2)
    expect(board.ofWorker('w-1')).toBeUndefined()
  })

  it('answers with the newest ticket when a session id was reused', () => {
    const board = new TicketBoard()
    board.create(draft({ id: 'tk-1', workerSessionId: 'w-1' }), 1)
    board.create(draft({ id: 'tk-2', workerSessionId: 'w-1' }), 5)
    expect(board.ofWorker('w-1')?.id).toBe('tk-2')
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run packages/core/tests/tickets.spec.ts`
Expected: FAIL —— `board.ofWorker is not a function`

- [ ] **Step 3: 实现**

在 `TicketBoard` 的 `followers()` 之后加：

```ts
  /**
   * The open ticket whose worker is this session.
   *
   * A worker knows one thing about itself — its own session id — and this is the
   * only place that id is mapped back onto a ticket. Newest wins when a retried
   * ticket reused an id: the live worker is the one that just started.
   *
   * @param sessionId - the worker's session id.
   * @returns the ticket, or undefined when this session is nobody's worker.
   */
  ofWorker(sessionId: string): Ticket | undefined {
    return [...this.tickets.values()]
      .filter((ticket) => ticket.status === 'open' && ticket.workerSessionId === sessionId)
      .sort((a, b) => b.updatedAt - a.updatedAt)[0]
  }
```

- [ ] **Step 4: 跑测试确认通过**

Run: `pnpm vitest run packages/core/tests/tickets.spec.ts`
Expected: PASS（全文件）

- [ ] **Step 5: 提交**

```bash
git add packages/core/src/dispatch/tickets.ts packages/core/tests/tickets.spec.ts
git commit -m "feat(core): map a worker session back to its open ticket"
```

---

### Task 2: worker → Super：`super110_report`

**Files:**
- Create: `packages/core/src/tools/report.ts`
- Modify: `packages/core/src/service.ts`（`Orchestrator.reportFromWorker`，`apply` 里全局注册）
- Modify: `packages/core/src/index.ts`（导出 + `inject` 加 `tools`）
- Test: `packages/core/tests/report-tool.spec.ts`

**Interfaces:**
- Consumes: `TicketBoard.ofWorker`（Task 1）
- Produces:
  - `reportTool(sink: WorkerReportSink)` —— `super110_report`
  - `Orchestrator.reportFromWorker(input: { sessionId: string; text: string; needReply: boolean }): { ok: true; ticketId: string; kind: 'progress' | 'blocked' } | { ok: false; reason: 'no-ticket' }`

- [ ] **Step 1: 写失败测试**

新建 `packages/core/tests/report-tool.spec.ts`：

```ts
import { describe, expect, it } from 'vitest'
import { reportTool } from '../src/tools/report.ts'
import type { WorkerReportInput } from '../src/tools/report.ts'

/** A sink that records instead of touching a board. */
function harness(
  outcome: { ok: true; ticketId: string; kind: 'progress' | 'blocked' } | { ok: false; reason: 'no-ticket' } = {
    ok: true,
    ticketId: 'tk-1',
    kind: 'progress',
  },
) {
  const seen: WorkerReportInput[] = []
  const tool = reportTool({
    reportFromWorker(input) {
      seen.push(input)
      return outcome
    },
  })
  return { tool, seen }
}

/** The executor hands the calling agent in; a tool that ignores it cannot resolve a ticket. */
const exec = { agent: { id: 'worker-7' }, signal: new AbortController().signal } as never

describe('super110_report', () => {
  it('reports as the agent that called it, not as whoever is reading', async () => {
    const h = harness()
    const result = await h.tool.execute({ text: '卡在 CI 上了' }, exec)
    expect(h.seen).toEqual([{ sessionId: 'worker-7', text: '卡在 CI 上了', needReply: false }])
    expect(result['ok']).toBe(true)
  })

  it('says so when no ticket claims this session', async () => {
    const h = harness({ ok: false, reason: 'no-ticket' })
    const result = await h.tool.execute({ text: '在跑' }, exec)
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('no-ticket')
  })

  it('refuses an empty line instead of filing one', async () => {
    const h = harness()
    const result = await h.tool.execute({ text: '   ' }, exec)
    expect(result['ok']).toBe(false)
    expect(h.seen).toEqual([])
  })
})
```

在 `packages/core/tests/supervisor.spec.ts` 追加。该文件的 harness 是唯一能造出「有活 worker 的票」的地方：fake `subagents.startActivation` 每次给 `childId: "worker-" + 计数`（第一张票就是 `worker-1`），`record.followups` 记录 `notify`。`working()` 照该文件 `describe("subscription")` 里同名辅助的写法：

```ts
describe('reportFromWorker', () => {
  /** A service with one dispatched ticket whose worker is still running. */
  async function working() {
    const h = harness({ workerPending: true })
    await h.service.start()
    await h.service['dispatcher'].dispatch({
      goal: '查清楚白屏原因',
      threads: [{ key: 'onebot/default/group:747348481', thread: group }],
      originTriggerId: 'super110/tool',
    })
    return h
  }

  it('files progress on the ticket and still wakes Super', async () => {
    const h = await working()
    const before = h.record.followups.length
    const outcome = h.service.reportFromWorker({ sessionId: 'worker-1', text: '读完了三个文件', needReply: false })
    expect(outcome).toEqual({ ok: true, ticketId: 'tk-1', kind: 'progress' })
    expect(h.service.listTicketReports('tk-1').at(-1)).toMatchObject({ kind: 'progress', text: '读完了三个文件' })
    // A worker that says something to nobody is a worker talking to itself.
    expect(h.record.followups).toHaveLength(before + 1)
  })

  it('wakes Super when the worker says it is waiting', async () => {
    const h = await working()
    const before = h.record.followups.length
    const outcome = h.service.reportFromWorker({ sessionId: 'worker-1', text: '要删库还是重建', needReply: true })
    expect(outcome).toEqual({ ok: true, ticketId: 'tk-1', kind: 'blocked' })
    expect(h.service.listTicketReports('tk-1').at(-1)?.kind).toBe('blocked')
    expect(h.record.followups).toHaveLength(before + 1)
  })

  it('ignores a session that is nobody worker', async () => {
    const h = await working()
    expect(h.service.reportFromWorker({ sessionId: 'ghost', text: 'hi', needReply: true })).toEqual({
      ok: false,
      reason: 'no-ticket',
    })
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run packages/core/tests/report-tool.spec.ts packages/core/tests/supervisor.spec.ts`
Expected: FAIL —— 模块不存在 / `reportFromWorker is not a function`

- [ ] **Step 3: 写工具**

新建 `packages/core/src/tools/report.ts`：

```ts
/**
 * `super110_report` — the worker's own mouth.
 *
 * A worker used to have exactly one moment to speak: the end of its run. A
 * question it needed answered mid-work could only travel as prose inside the
 * final report, which arrived after the work had already gone the wrong way.
 *
 * @module @super110/core/tools/report
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'

/** What one report did. */
export type WorkerReportOutcome =
  | { readonly ok: true; readonly ticketId: string; readonly kind: 'progress' | 'blocked' }
  | { readonly ok: false; readonly reason: 'no-ticket' }

export interface WorkerReportInput {
  /** The worker's own session id, taken from `exec.agent.id`. */
  readonly sessionId: string
  readonly text: string
  /** Whether the worker has stopped and needs an answer to continue. */
  readonly needReply: boolean
}

export interface WorkerReportSink {
  reportFromWorker(input: WorkerReportInput): WorkerReportOutcome
}

export function reportTool(sink: WorkerReportSink) {
  return defineTool({
    name: 'super110_report',
    description:
      '跟上级说一句话，它会立刻看到（会为此醒一轮）。干活途中要补充信息、发现方向不对、要人拍板时用它：need_reply=true 表示「我停在这儿等答复」。不要用它交代结果——活干完直接结束，结果自己会交上去；也不要每一步都汇报，只在你确实带来新信息时用。',
    parameters: {
      text: { type: 'string', required: true, description: '要说的话，一句话说清。' },
      need_reply: {
        type: 'boolean',
        description: '可选。默认 false；没有答复就没法继续做时才写 true。',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const sessionId = exec.agent === undefined ? '' : String(exec.agent.id)
      if (sessionId === '') {
        return { ok: false, reason: 'no-session', message: '这个工具只在某张票的下属会话里可用。' } as unknown as JsonValue
      }
      const text = args.text.trim()
      if (text === '') return { ok: false, reason: 'empty-text', message: 'text 不能为空。' } as unknown as JsonValue
      const outcome = sink.reportFromWorker({ sessionId, text, needReply: args.need_reply === true })
      if (!outcome.ok) {
        return { ok: false, reason: outcome.reason, message: '你现在没有在进行中的票，没什么可回报的。' } as unknown as JsonValue
      }
      return { ok: true, ticket_id: outcome.ticketId, kind: outcome.kind } as unknown as JsonValue
    },
  })
}
```

- [ ] **Step 4: 服务层实现**

在 `Orchestrator` 的 `notify()` 上方加：

```ts
  /**
   * One line from a running worker.
   *
   * The line always lands on the ticket — the board, the panel and the next
   * prompt all read it from there — and it *also* wakes Super, both kinds.
   * Waking only on `blocked` was the first design and it was wrong: Super is the
   * one part of this system that speaks, and a worker that talks to nobody is a
   * worker talking to itself.
   *
   * Waking is not the same as owing an answer: `remindUnansweredTurn` is armed
   * by a message from a person and never by `notify`, so a turn woken here can
   * end in silence without being chased. The notice says that out loud, because
   * a model that reads "your worker reported" and feels obliged to tell somebody
   * turns every progress line into a message to a group.
   *
   * `blocked` rather than a new report kind for the waiting case: it already
   * means "stopped until somebody answers", it is what `super110_wait` treats as
   * settled, and it needs no migration for tickets already on disk.
   *
   * @param input - the calling worker session, what it said, whether it waits.
   * @returns the ticket it landed on and how the line was filed.
   */
  reportFromWorker(input: {
    readonly sessionId: string
    readonly text: string
    readonly needReply: boolean
  }): { ok: true; ticketId: string; kind: 'progress' | 'blocked' } | { ok: false; reason: 'no-ticket' } {
    const ticket = this.board.ofWorker(input.sessionId)
    if (ticket === undefined) return { ok: false, reason: 'no-ticket' }
    const now = Date.now()
    const kind = input.needReply ? 'blocked' : 'progress'
    this.board.report(
      ticket.id,
      { kind, text: input.needReply ? '下属在等答复：' + input.text : input.text, at: now },
      now,
    )
    // One conversation among the ticket threads makes that conversation the
    // default target; several, and the wake names no room at all.
    const only = ticket.threads.length === 1 ? ticket.threads[0]?.thread : undefined
    const head = '下属 ' + ticket.id + '（' + ticket.goal.slice(0, 40) + '）'
    this.notify(
      input.needReply
        ? '<notice>' + head + '停下来等答复：' + input.text +
          '。要回它就 super110_tell；答案要给人看就 super110_reply。</notice>'
        : '<notice>' + head + '报了一句进展：' + input.text +
          '。这是进展，不必回话；只有用户该知道的事才用 super110_reply 说出去。</notice>',
      (input.needReply ? '下属等答复 ' : '下属进展 ') + ticket.id,
      only,
    )
    return { ok: true, ticketId: ticket.id, kind }
  }
```

- [ ] **Step 5: 全局注册 + 导出 + inject**

`packages/core/src/index.ts`：`inject` 末尾加 `'tools'`：

```ts
export const inject = ['agents', 'subagents', 'workspaceRegistry', 'permissionPresets', 'sessionTitle', 'systemPrompt', 'tools']
```

并在 `export *` 区加 `export * from './tools/report.ts'`（tell / peek 在各自任务里补）。

`packages/core/src/service.ts` 的 `apply()` 里，`claimSettingsSection(...)` 之后加：

```ts
  // The worker's mouth. Global on purpose: the global layer is the only one a
  // worker inherits without configuration, and the resident session's own
  // boundary (SUPERVISOR_ALLOW) keeps it away from the side that must not have
  // it. A per-session registration would reach the router and nothing else —
  // see AGENTS.md, "工具放哪一层".
  ctx.tools.register(reportTool({ reportFromWorker: (input) => service.reportFromWorker(input) }))
```

（`import { reportTool } from './tools/report.ts'` 加进 service.ts 的导入区。）

- [ ] **Step 6: 跑测试确认通过**

Run: `pnpm vitest run packages/core/tests/report-tool.spec.ts packages/core/tests/supervisor.spec.ts`
Expected: PASS

- [ ] **Step 7: 提交**

```bash
git add packages/core/src/tools/report.ts packages/core/src/service.ts packages/core/src/index.ts \
  packages/core/tests/report-tool.spec.ts packages/core/tests/supervisor.spec.ts
git commit -m "feat(core): let a worker report mid-work over super110_report"
```

---

### Task 3: Super → worker：`super110_tell`

**Files:**
- Modify: `packages/core/src/dispatch/dispatcher.ts`（`tell`）
- Create: `packages/core/src/tools/tell.ts`
- Modify: `packages/core/src/service.ts`（`tellWorker` + installTools 注册）
- Modify: `packages/core/src/index.ts`（导出）
- Test: `packages/core/tests/tell-tool.spec.ts`

**Interfaces:**
- Consumes: `WorkerSpawner.send(sessionId, content, signal)`（已存在）、`Dispatcher` 的 `controllers`
- Produces:
  - `Dispatcher.tell(id: string, message: string): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'closed' | 'no-worker' }>`
  - `tellTool({ dispatcher })` —— `super110_tell`
  - `Orchestrator.tellWorker(id, message)` —— 转发，给测试与包外调用

- [ ] **Step 1: 写失败测试**

新建 `packages/core/tests/tell-tool.spec.ts`（fake spawner 的形状照 `dispatcher.spec.ts` 抄一份本地的）：

```ts
import { describe, expect, it } from 'vitest'
import type { ThreadRef } from '../src/domain/model.ts'
import { Dispatcher } from '../src/dispatch/dispatcher.ts'
import { WorkerPool } from '../src/dispatch/pool.ts'
import { TicketBoard } from '../src/dispatch/tickets.ts'
import type { WorkerJob, WorkerResult, WorkerSpawner } from '../src/dispatch/spawner.ts'
import { tellTool } from '../src/tools/tell.ts'

const NOW = 1_700_000_000_000
const thread: ThreadRef = { source: 'onebot', instance: 'default', channel: 'group', channelId: '747348481' }

function harness() {
  const board = new TicketBoard()
  const sends: { sessionId: string; content: string }[] = []
  const settle: ((r: WorkerResult) => void)[] = []
  const spawner: WorkerSpawner = {
    async spawn(job: WorkerJob) {
      return {
        sessionId: 'worker-' + job.ticketId,
        result: new Promise<WorkerResult>((resolve) => settle.push(resolve)),
        dispose: async () => {},
      }
    },
    async send(sessionId, content) {
      sends.push({ sessionId, content })
    },
    interrupt() {},
  }
  const dispatcher = new Dispatcher({ board, pool: new WorkerPool(2), spawner, now: () => NOW })
  return { board, dispatcher, sends, settle, tool: tellTool({ dispatcher }) }
}

async function dispatched(h: ReturnType<typeof harness>) {
  const result = await h.dispatcher.dispatch({
    goal: '查清楚白屏原因',
    threads: [{ key: 'onebot/default/group:747348481', thread }],
    originTriggerId: 'super110/tool',
    fromPerson: true,
  })
  return result.ticket.id
}

describe('Dispatcher.tell', () => {
  it('hands the message to the worker that is running', async () => {
    const h = harness()
    const id = await dispatched(h)
    expect(await h.dispatcher.tell(id, '别动生产库')).toEqual({ ok: true })
    expect(h.sends).toEqual([{ sessionId: 'worker-' + id, content: '别动生产库' }])
    // The instruction is on the record: whoever reads the ticket later sees who
    // steered it and when.
    expect(h.board.get(id)?.reports.at(-1)?.text).toContain('别动生产库')
  })

  it('refuses a ticket that has no live worker', async () => {
    const h = harness()
    const id = await dispatched(h)
    h.settle[0]?.({ stopReason: 'completed', output: 'done' })
    await Promise.resolve()
    await Promise.resolve()
    expect(await h.dispatcher.tell(id, '再说一句')).toEqual({ ok: false, reason: 'no-worker' })
  })

  it('refuses a ticket that ended', async () => {
    const h = harness()
    const id = await dispatched(h)
    await h.dispatcher.cancel(id, 'stop')
    expect(await h.dispatcher.tell(id, 'hi')).toEqual({ ok: false, reason: 'closed' })
  })

  it('refuses an unknown ticket', async () => {
    const h = harness()
    expect(await h.dispatcher.tell('tk-9', 'hi')).toEqual({ ok: false, reason: 'not-found' })
  })
})

describe('super110_tell', () => {
  it('turns a refusal into words a model can act on', async () => {
    const h = harness()
    const id = await dispatched(h)
    h.settle[0]?.({ stopReason: 'completed', output: 'done' })
    await Promise.resolve()
    await Promise.resolve()
    const result = await h.tool.execute({ ticket_id: id, message: '再补一句' })
    expect(result['ok']).toBe(false)
    expect(String(result['message'])).toContain('super110_retry')
  })
})
```

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run packages/core/tests/tell-tool.spec.ts`
Expected: FAIL —— `dispatcher.tell is not a function`

- [ ] **Step 3: 实现 `Dispatcher.tell`**

在 `Dispatcher` 的 `signalOf()` 之后加：

```ts
  /**
   * Hand one message to a ticket's running worker.
   *
   * The signal is the ticket's own controller, never a turn's: sendMessage owns
   * the caller only until inbox acceptance, and a turn's signal would tie a
   * worker's inbox to the length of the turn that steered it.
   *
   * @param id - ticket id.
   * @param message - what to say to the worker.
   * @returns whether a live worker took it.
   */
  async tell(
    id: string,
    message: string,
  ): Promise<{ ok: true } | { ok: false; reason: 'not-found' | 'closed' | 'no-worker' }> {
    const { board } = this.deps
    const ticket = board.get(id)
    if (ticket === undefined) return { ok: false, reason: 'not-found' }
    if (ticket.status !== 'open') return { ok: false, reason: 'closed' }
    const sessionId = ticket.workerSessionId
    const signal = this.controllers.get(id)?.signal
    if (sessionId === undefined || signal === undefined) return { ok: false, reason: 'no-worker' }
    try {
      await this.deps.spawner.send(sessionId, message, signal)
    } catch {
      // A worker that vanished between the lookup and the send is not a live
      // target; the caller's next move (retry) is the same either way.
      return { ok: false, reason: 'no-worker' }
    }
    // Written down, and it moves the heartbeat: somebody is steering this ticket
    // right now, so the watchdog must not read the silence as a wedge.
    board.report(id, { kind: 'progress', text: '上级指示：' + message, at: this.now }, this.now)
    return { ok: true }
  }
```

- [ ] **Step 4: 写工具**

新建 `packages/core/src/tools/tell.ts`：

```ts
/**
 * `super110_tell` — steering a worker that is already running.
 *
 * Without it the only ways to influence a dispatched ticket were cancel and
 * retry, which throw away everything the worker has done so far.
 *
 * @module @super110/core/tools/tell
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { Dispatcher } from '../dispatch/dispatcher.ts'

export interface TellToolOptions {
  readonly dispatcher: Pick<Dispatcher, 'tell'>
}

export function tellTool(options: TellToolOptions) {
  return defineTool({
    name: 'super110_tell',
    description:
      '给正在干活的下属发一句话：追加要求、纠偏、催进度、回答它的问题都行。它在下一个步骤边界收到，不会打断它当前那一步。它已经跑完就发不到，那种情况用 super110_retry 重来一次。',
    parameters: {
      ticket_id: { type: 'string', required: true, description: '票据号。' },
      message: { type: 'string', required: true, description: '要对它说的话。' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const id = args.ticket_id.trim()
      if (id === '') return { ok: false, reason: 'empty-id', message: 'ticket_id 不能为空。' } as unknown as JsonValue
      const message = args.message.trim()
      if (message === '') return { ok: false, reason: 'empty-message', message: 'message 不能为空。' } as unknown as JsonValue
      const outcome = await options.dispatcher.tell(id, message)
      if (outcome.ok) return { ok: true, ticket_id: id, delivered: true } as unknown as JsonValue
      const said =
        outcome.reason === 'not-found'
          ? '没有票据 ' + id + '。'
          : outcome.reason === 'closed'
            ? '票据 ' + id + ' 已经结束了，发不过去。'
            : '票据 ' + id + ' 现在没有在跑的下属，用 super110_retry 重跑一次再发。'
      return { ok: false, reason: outcome.reason, message: said } as unknown as JsonValue
    },
  })
}
```

- [ ] **Step 5: 接到 Super 的工具集**

`packages/core/src/service.ts` 的 `installTools` 里，`agentCtx.tools.register(cancelTool(shared))` 之后加一行：

```ts
        agentCtx.tools.register(tellTool({ dispatcher: this.dispatcher }))
```

`Orchestrator` 上补转发方法（放在 `reportFromWorker` 旁边）：

```ts
  /** Steer one running worker. */
  tellWorker(id: string, message: string): ReturnType<Dispatcher['tell']> {
    return this.dispatcher.tell(id, message)
  }
```

`packages/core/src/index.ts` 加 `export * from './tools/tell.ts'`。

- [ ] **Step 6: 跑测试确认通过**

Run: `pnpm vitest run packages/core/tests/tell-tool.spec.ts`
Expected: PASS

- [ ] **Step 7: 提交**

```bash
git add packages/core/src/dispatch/dispatcher.ts packages/core/src/tools/tell.ts \
  packages/core/src/service.ts packages/core/src/index.ts packages/core/tests/tell-tool.spec.ts
git commit -m "feat(core): steer a running worker with super110_tell"
```

---

### Task 4: 「它现在在干什么」：`super110_peek`

**Files:**
- Create: `packages/core/src/tools/peek.ts`
- Modify: `packages/core/src/service.ts`（`WorkerPeekView`、`peekWorker`、installTools 注册）
- Modify: `packages/core/src/index.ts`（导出）
- Modify: `packages/core/package.json`（加 `@deepseek-ai/dsh-session-query`）
- Test: `packages/core/tests/peek-tool.spec.ts`

**Interfaces:**
- Consumes: `TicketBoard.get`、`ctx.get('sessionQuery')`、`extractSessionEventText`
- Produces:
  - `WorkerPeekView`（见 Step 4）
  - `Orchestrator.peekWorker(id: string, limit?: number): Promise<WorkerPeekView | undefined>`
  - `peekTool({ peek })` —— `super110_peek`

- [ ] **Step 1: 写失败测试**

新建 `packages/core/tests/peek-tool.spec.ts`：

```ts
import { describe, expect, it } from 'vitest'
import { peekTool } from '../src/tools/peek.ts'
import type { WorkerPeekView } from '../src/service.ts'

const view: WorkerPeekView = {
  ticketId: 'tk-1',
  goal: '查清楚白屏原因',
  stage: 'working',
  running: true,
  quietMs: 4_000,
  latestReport: { kind: 'progress', text: '在读 bundle 入口', at: 1 },
  recent: ['tool/call: read src/main.ts', 'assistant: 入口在 build/serve.ts'],
}

describe('super110_peek', () => {
  it('passes the ticket id through and returns what the worker did', async () => {
    const tool = peekTool({ peek: async () => view })
    const result = await tool.execute({ ticket_id: 'tk-1' })
    expect(result['ok']).toBe(true)
    expect(result['recent']).toEqual(view.recent)
    expect(result['running']).toBe(true)
  })

  it('says a ticket does not exist instead of returning an empty list', async () => {
    const tool = peekTool({ peek: async () => undefined })
    const result = await tool.execute({ ticket_id: 'tk-9' })
    expect(result['ok']).toBe(false)
    expect(result['reason']).toBe('not-found')
  })

  it('says when nobody can read the log, rather than claiming the worker is idle', async () => {
    const tool = peekTool({ peek: async () => ({ ...view, recent: [] }) })
    const result = await tool.execute({ ticket_id: 'tk-1' })
    expect(result['ok']).toBe(true)
    expect(result['recent']).toEqual([])
    expect(String(result['note'])).toContain('读不到')
  })
})
```

再在 `packages/core/tests/supervisor.spec.ts` 加取数测试。该文件的 harness `get()` 目前只认 `storageDomain`，先给它加一个 `sessionQuery` 分支（假事件必须带 `data`，否则抽不出文本）：

```ts
    get: (name: string) => {
      if (name === 'sessionQuery') {
        return {
          listEvents: async () => [{ seq: 1 }, { seq: 2 }],
          readEvent: async () => ({
            events: [
              { type: 'tool/call', data: { name: 'read', arguments: { path: 'src/main.ts' } } },
              { type: 'assistant', data: { text: '入口在 build/serve.ts' } },
            ],
          }),
        }
      }
      return name === 'storageDomain' && options.withStorage !== false
        ? { open: async (spec: { name: string }) => domains[spec.name] }
        : undefined
    },
```

然后追加：

```ts
describe('peekWorker', () => {
  it("describes the last few session events of the worker", async () => {
    const h = harness({ workerPending: true })
    await h.service.start()
    await h.service['dispatcher'].dispatch({
      goal: '查清楚白屏原因',
      threads: [{ key: 'onebot/default/group:747348481', thread: group }],
      originTriggerId: 'super110/tool',
    })
    const view = await h.service.peekWorker('tk-1', 2)
    expect(view?.recent).toHaveLength(2)
    expect(view?.recent.at(-1)).toContain('build/serve.ts')
    expect(view?.running).toBe(true)
  })

  it("says nothing rather than guessing when the log cannot be read", async () => {
    const h = harness({ workerPending: true, withSessionQuery: false })
    await h.service.start()
    await h.service['dispatcher'].dispatch({
      goal: '查清楚白屏原因',
      threads: [{ key: 'onebot/default/group:747348481', thread: group }],
      originTriggerId: 'super110/tool',
    })
    const view = await h.service.peekWorker('tk-1')
    expect(view?.recent).toEqual([])
  })
})
```

（`withSessionQuery` 是给 `HarnessOptions` 加的一个开关，默认 `true`；`false` 时 `get()` 对 `sessionQuery` 返回 `undefined`。）

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run packages/core/tests/peek-tool.spec.ts`
Expected: FAIL —— 模块不存在

- [ ] **Step 3: 加依赖**

`packages/core/package.json` 三处同步加 `"@deepseek-ai/dsh-session-query": "^0.2.2-rc.1"`：`peerDependencies`、`devDependencies`、`peerDependenciesMeta`（值 `{ "optional": true }`）。然后 `pnpm install`。

- [ ] **Step 4: 服务层取数**

`packages/core/src/service.ts` 顶部加 `import { extractSessionEventText } from '@deepseek-ai/dsh-session-query'`；`WorkerPeekView` 与 `TicketView` 放同一处接口区：

```ts
/** What one worker has been doing, projected for the model that has to say it. */
export interface WorkerPeekView {
  readonly ticketId: string
  readonly goal: string
  readonly stage: string
  /** Whether the ticket's assignment is running right now. */
  readonly running: boolean
  /** Milliseconds since the ticket last heard anything from the worker. */
  readonly quietMs: number
  readonly latestReport?: { readonly kind: string; readonly text: string; readonly at: number }
  /** Recent session events, oldest first, each already trimmed. Empty when unreadable. */
  readonly recent: readonly string[]
}
```

在 `Orchestrator` 上（`reportFromWorker` 附近）加：

```ts
  /**
   * What a ticket's worker has been doing, as evidence for Super to summarise.
   *
   * The rows are deliberately raw: who is talking to a person is Super's model,
   * and a second summarising call would add latency, cost and a prompt that
   * drifts. This only bounds the evidence — how many rows, how long each.
   *
   * @param id - ticket id.
   * @param limit - how many recent session events to describe.
   * @returns the view, or undefined when there is no such ticket.
   */
  async peekWorker(id: string, limit = 10): Promise<WorkerPeekView | undefined> {
    const ticket = this.board.get(id)
    if (ticket === undefined) return undefined
    const latest = ticket.reports.at(-1)
    return {
      ticketId: ticket.id,
      goal: ticket.goal,
      stage: this.dispatcher.stageOf(ticket.id) ?? 'unknown',
      running: ticket.assignment?.status === 'running',
      quietMs: Math.max(0, Date.now() - ticket.heartbeatAt),
      ...(latest === undefined ? {} : { latestReport: { kind: latest.kind, text: latest.text, at: latest.at } }),
      recent: await this.workerLastEvents(ticket.workerSessionId, limit),
    }
  }

  /**
   * The last few things a worker's own session did.
   *
   * `sessionQuery` is optional — a deployment without it keeps working, it just
   * cannot answer this question, and saying nothing is better than inventing
   * "it is idle".
   */
  private async workerLastEvents(sessionId: string | undefined, limit: number): Promise<readonly string[]> {
    if (sessionId === undefined) return []
    const query = this.options.ctx.get?.('sessionQuery') as
      | {
          listEvents?: (id: string) => Promise<readonly { seq: number }[]>
          readEvent?: (request: {
            sessionId: string
            seq: number
            before?: number
          }) => Promise<{ events: readonly unknown[] }>
        }
      | undefined
    if (typeof query?.listEvents !== 'function' || typeof query.readEvent !== 'function') return []
    try {
      const events = await query.listEvents(sessionId)
      const last = events.at(-1)
      if (last === undefined) return []
      const window = await query.readEvent({ sessionId, seq: last.seq, before: Math.max(0, limit - 1) })
      const rows: string[] = []
      for (const event of window.events) {
        const type = (event as { type?: string }).type ?? 'event'
        // extractSessionEventText knows the first-party semantic events and
        // returns '' for anything else, so an unknown event would silently
        // drop out of the evidence. The data snapshot is the fallback: less
        // pretty, never empty when there is something to see.
        const semantic = extractSessionEventText(event as never).replace(/\s+/g, ' ').trim()
        const text =
          semantic !== ''
            ? semantic
            : JSON.stringify((event as { data?: unknown }).data ?? '')
                .replace(/\s+/g, ' ')
                .replace(/["{}]/g, '')
                .trim()
        if (text === '') continue
        rows.push(type + ': ' + text.slice(0, 160))
      }
      return rows
    } catch (error: unknown) {
      this.hostLog(
        'warn',
        'could not read worker session ' + sessionId + ': ' + (error instanceof Error ? error.message : String(error)),
      )
      return []
    }
  }
```

- [ ] **Step 5: 写工具并接进 Super 的工具集**

新建 `packages/core/src/tools/peek.ts`：

```ts
/**
 * `super110_peek` — what a worker is doing right now.
 *
 * `super110_status` answers a different question: it reports what the ticket
 * says, and a worker that has not reported yet has nothing to say. This one
 * reads the worker's own session log, which is never silent.
 *
 * @module @super110/core/tools/peek
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { WorkerPeekView } from '../service.ts'

export interface PeekToolOptions {
  readonly peek: (ticketId: string) => Promise<WorkerPeekView | undefined>
}

export function peekTool(options: PeekToolOptions) {
  return defineTool({
    name: 'super110_peek',
    description:
      '看某个下属现在在干什么：它最近动过哪些东西、最后一条回报是什么、多久没动静。用户问「它在干什么 / 怎么还没好」，或者你想跟他说进展时用它；拿到之后用一两句话总结给他听，不要把这些行原样贴出去。',
    parameters: {
      ticket_id: { type: 'string', required: true, description: '票据号。' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args) {
      const id = args.ticket_id.trim()
      if (id === '') return { ok: false, reason: 'empty-id', message: 'ticket_id 不能为空。' } as unknown as JsonValue
      const view = await options.peek(id)
      if (view === undefined) {
        return { ok: false, reason: 'not-found', message: '没有票据 ' + id + '。' } as unknown as JsonValue
      }
      return {
        ok: true,
        ticket_id: view.ticketId,
        goal: view.goal,
        stage: view.stage,
        running: view.running,
        quiet_ms: view.quietMs,
        latest_report: view.latestReport ?? null,
        recent: view.recent,
        ...(view.recent.length === 0 ? { note: '会话日志读不到（或它还没写任何东西），只能看票据上最后一条回报。' } : {}),
      } as unknown as JsonValue
    },
  })
}
```

`service.ts` 的 `installTools` 里，`statusTool(shared)` 之后加：

```ts
        agentCtx.tools.register(peekTool({ peek: (id) => this.peekWorker(id) }))
```

`packages/core/src/index.ts` 加 `export * from './tools/peek.ts'`。

- [ ] **Step 6: 跑测试确认通过**

Run: `pnpm vitest run packages/core/tests/peek-tool.spec.ts packages/core/tests/supervisor.spec.ts`
Expected: PASS

- [ ] **Step 7: 提交**

```bash
git add packages/core/src/tools/peek.ts packages/core/src/service.ts packages/core/src/index.ts \
  packages/core/package.json pnpm-lock.yaml packages/core/tests/peek-tool.spec.ts packages/core/tests/supervisor.spec.ts
git commit -m "feat(core): read a worker's own log with super110_peek"
```

---

### Task 5: 提示词与能力边界对齐

**Files:**
- Modify: `packages/worker-prompt/src/index.ts`
- Modify: `packages/worker-prompt/tests/prompt.spec.ts`
- Modify: `packages/core/src/service.ts`（`situationalContext` 末句）
- Test: `packages/core/tests/supervisor.spec.ts`、`packages/core/tests/situational-context.spec.ts`

**Interfaces:**
- Consumes: Task 2 的 `super110_report`、Task 3/4 的 `super110_tell` / `super110_peek`

- [ ] **Step 1: 写失败测试**

`packages/core/tests/supervisor.spec.ts`：构造 harness 时 `toolNames` 加上 `'super110_report'`，并在断言 deny 名单处加：

```ts
    // The worker's mouth is global, so the router's whitelist boundary must take
    // it away: Super speaks through super110_reply, never as a worker.
    expect(h.record.restricts.at(-1)?.deny).toContain('super110_report')
```

`packages/core/tests/situational-context.spec.ts` 里加：

```ts
  it('names the two tools that reach a running worker', () => {
    const text = h.service.situationalContext()
    expect(text).toContain('super110_tell')
    expect(text).toContain('super110_peek')
  })
```

`packages/worker-prompt/tests/prompt.spec.ts`：把 `expect(WORK_RULES).toContain('要人做决定就写清要人做什么')` 改成 `expect(WORK_RULES).toContain('要人拍板就说清要他决定什么')`，并加 `expect(WORK_RULES).toContain('super110_report')`。长度断言（`< 560`）保持不动。

- [ ] **Step 2: 跑测试确认失败**

Run: `pnpm vitest run packages/core/tests/supervisor.spec.ts packages/core/tests/situational-context.spec.ts packages/worker-prompt`
Expected: 三处 FAIL

- [ ] **Step 3: 改 worker 侧那句话**

`packages/worker-prompt/src/index.ts` 第 8 条改为：

```ts
  '8. 做不到就说做不到。不要用「近似实现」「暂时这样」把没做完的事说成做完了。要人拍板就说清要他决定什么，用 super110_report(need_reply=true) 问上去。',
```

现有 `WORK_RULES` 是 **547 字符、测试上限 560**，这条改完会超。同时把第 2 条压掉一段解释：

```ts
  '2. 信息不足按合理假设推进，不要反问。',
```

（原句是「信息不足按合理假设推进，不要反问：反问了这件活就停在那儿。」——结论没变，只是删掉解释。）

- [ ] **Step 4: 改 Super 侧那句话**

`packages/core/src/service.ts` 的 `situationalContext()` 返回数组最后一行改为：

```ts
      '这些活是下属代理在做，你不用自己动手。要用结果就用 super110_reply 说给人听，要停就 super110_cancel，要知道它现在在干什么就用 super110_peek，要它改方向就用 super110_tell。',
```

- [ ] **Step 5: 跑测试确认通过**

Run: `pnpm vitest run packages/core/tests/supervisor.spec.ts packages/core/tests/situational-context.spec.ts packages/worker-prompt`
Expected: PASS

- [ ] **Step 6: 提交**

```bash
git add packages/worker-prompt/src/index.ts packages/worker-prompt/tests/prompt.spec.ts \
  packages/core/src/service.ts packages/core/tests/supervisor.spec.ts packages/core/tests/situational-context.spec.ts
git commit -m "docs(prompt): point both sides at the new channel"
```

---

### Task 6: 文档与真机验证

**Files:**
- Modify: `docs/architecture.md`（能力边界表 + 一段通道说明）
- Modify: `docs/STATUS.md`（一行）

- [ ] **Step 1: 更新架构文档的工具表**

`docs/architecture.md` 里 `super110-router` / `super110-worker` 对照表的「发信」「编排」两行改为：

```markdown
| 发信 | `super110_reply`（scoped） | `super110_report`（**全局注册**，唯一能跟上级说话的工具） |
| 编排 | `super110_dispatch/status/cancel/retry/wait/tell/peek` | — |
```

并在表后补一段：

```markdown
**双向通道**：worker 用 `super110_report` 往票据上追加一行（`need_reply=true` 时记为 `blocked` 并用 `notify` 叫醒 Super）；Super 用 `super110_tell` 把话投进运行中 worker 的 inbox（`ctx.subagents.sendMessage`，下一个步骤边界生效）；`super110_peek` 读 worker 自己的会话日志（`ctx.sessionQuery.listEvents` + `readEvent`），把最近几条动作交给 Super 的模型去总结。三条都不新增配置。
```

- [ ] **Step 2: 决策日志**

`docs/STATUS.md` 表末加一行（编号接上一行）：

```markdown
| NN | worker 与 Super 双向通信 | **达成** | `super110_report` 全局注册（worker 继承、router 被白名单挡掉）、`super110_tell` 走 `sendMessage`、`super110_peek` 走 `sessionQuery`。两种汇报都 `notify` 唤醒——没人叫醒 Super，worker 中途说的话就等于没说过；唤醒不等于必须回话，`remindUnansweredTurn` 只由真人消息 arm。 |
```

- [ ] **Step 3: 四件套**

```bash
pnpm typecheck && pnpm test && pnpm build && pnpm check
```

Expected: 全绿。

- [ ] **Step 4: 真机验证（`.dsh-dev` 实例）**

```bash
pnpm link:dev && pnpm dev
```

在 IM 里依次验证，每条都要看到**世界**的变化而不是模型的自述：

1. 「查一下 X 项目现在能不能 build」→ Super 派票 → 接着说「它在干什么」→ Super 调 `super110_peek` 并给出人话总结（面板上该票的 worker session 与日志行对得上）。
2. 同一张票跑到一半，说「不要动生产库」→ Super 调 `super110_tell` → worker 的会话里出现这条消息，票据多一条 `progress`（`上级指示：…`）。
3. worker 中途调一次 `super110_report`（`need_reply=false`）→ 票据出现 `progress`，**Super 也确实被叫醒了一轮**（会话里能看到那条 notice），但用户没收到多余消息——这是「叫醒 ≠ 必须回话」的那条线。
4. 让 worker 卡在一个需要拍板的问题上 → worker 调 `super110_report(need_reply=true)` → 票据出现 `blocked`，Super 被叫醒并把问题说给人听。
5. 重启 dev 进程后 open 票仍按原任务恢复（回归检查，确认新通道没动恢复路径）。

- [ ] **Step 5: 提交**

```bash
git add docs/architecture.md docs/STATUS.md
git commit -m "docs: record the worker-super channel"
```

---

## 自检

**Spec 覆盖**

| 需求 | 落点 |
|---|---|
| worker → Super 说话 | Task 2（`super110_report`，普通 / 要答复两档） |
| Super → worker 说话 | Task 3（`super110_tell`） |
| 一个工具让模型总结 worker 在干什么 | Task 4（`super110_peek`，喂证据给 Super 的模型总结；「用一两句话总结」写进工具描述）+ Task 5 |
| 不影响既有边界 | Task 5（router deny 断言、两处措辞） |
| 可回归 | Task 6 Step 3 / 4 |

**占位符扫描**：无 TBD、无「加适当的错误处理」；每个代码步骤都给了可直接粘贴的实现。

**类型一致性**：`ofWorker` → `reportFromWorker(input)` → `reportTool(sink)` → `Dispatcher.tell` → `tellTool({ dispatcher })` → `WorkerPeekView` → `peekWorker` → `peekTool({ peek })`；返回形状与 `reason` 名一致（`not-found` / `closed` / `no-worker` / `no-ticket` / `empty-*`）。

**明确不做**

- 不做 worker 汇报节流配置：两种汇报都唤醒 Super，刷屏的风险靠工具描述（「只在你确实带来新信息时用」）与 notice 文案（「这是进展，不必回话」）约束，而不是靠一段会让人调错的节流参数。
- 不做「Super 问、worker 答」的两步工具：`tell` + `report` 组合已经够用，多一个工具多一条会漂移的路径。
- 不给 worker 做 `super110_peek`：它读自己的日志没有意义。
- 不接管 DSH 原生的 `send_message`：让 worker 自由填会话 id 会绕过票据归属。
