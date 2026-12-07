# 票据超时与接续 实现计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use subagent-driven-development (recommended) or executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 去掉按墙钟强行打断 worker / 取消 Super 回合的超时，并让 Super 能把被终止的票据接续起来跑。

**Architecture:** 判定权从墙钟移回「谁真的知道发生了什么」：worker 自己结算、人叫停、进程重启恢复。票据生命周期新增「ended 可回 open」，接续复用已有的 `Dispatcher.retry` 与 `launch`（本地票用 `existingSessionId` 冷续同一 worker 会话，远端票换 attempt）。终止事件通过 `Watchdog.noteTerminated` 汇总，在 Super 空闲时一次性告知。

**Tech Stack:** TypeScript + Cordis + vitest + pnpm（`@super110/core`）。

**Spec:** `docs/plans/2026-12-07-ticket-resume-design.md`

## Global Constraints

- 零源码 patch：不修改 DeepSeek Harness checkout，只改进本仓 `packages/`。
- 不导出 default；插件导出 `name` / `inject` / `Config` / `apply`。
- 配置用 Schemastery schema，默认值写在 schema 里。
- 测试只 mock 非确定边界（LLM、网络、时钟）；断言「世界」而不是返回值。
- 每个任务一个提交；提交信息用 `feat(core):` / `refactor(core):` 前缀。
- 结束前 `pnpm check` 必须绿（typecheck + test + build + check）。

---

### Task 1: 删掉 worker 回合强杀与两条死配置

**Files:**
- Modify: `packages/core/src/watchdog/watchdog.ts`
- Modify: `packages/core/src/dispatch/dispatcher.ts:690-699`
- Modify: `packages/core/src/service.ts:332-356`
- Modify: `packages/core/src/index.ts:86-97,225-239,347-358`
- Modify: `packages/core/cordis.patch.yml:122-126`
- Test: `packages/core/tests/watchdog.spec.ts`, `packages/core/tests/dispatcher.spec.ts`, `packages/core/tests/config.spec.ts`, 以及所有 Config 测试夹具（`grep -rl workerTurnTimeoutMs packages`）

**Interfaces:**
- Consumes: 现有 `WatchdogPolicy` / `WatchdogDeps` / `Config`。
- Produces: `WatchdogPolicy` 去掉 `workerTurnTimeoutMs`；`WatchdogAction` 去掉 `fail-ticket`；`WatchdogDeps` 去掉 `onWorkerTimeout`；`Dispatcher` 去掉 `timeoutRemoteWorker(ticket, reason)`；`Config` 去掉 `workerTurnTimeoutMs` 与 `backgroundJobLimitMs`。

- [ ] **Step 1: 先改 watchdog 的判定与动作**

`packages/core/src/watchdog/watchdog.ts`：

1. `WatchdogPolicy` 删掉 `workerTurnTimeoutMs` 字段及其注释；
2. `WatchdogAction` 删掉 `{ kind: 'fail-ticket' ... }` 一行；
3. `WatchdogDeps` 删掉 `readonly onWorkerTimeout?: (ticket: Ticket, reason: string) => void`；
4. `sweep()` 里删掉 Super 回合段之外的 `inspectTicket` 第 1 条（`elapsed > workerTurnTimeoutMs`）；
5. `apply()` 删掉 `case 'fail-ticket'` 整个分支；
6. `inspectTicket` 在 `const latest = ticket.reports.at(-1)` 之后加一行，避免同一张已降级的票每轮重复追加报告：

```ts
    const latest = ticket.reports.at(-1)
    if (latest?.kind === 'ready') return undefined
    // Already demoted: the decision is with a person now, and re-reporting it
    // every sweep grows the report list without changing anything.
    if (latest?.kind === 'dropped') return undefined
```

- [ ] **Step 2: 删掉 dispatcher 的远端强杀入口**

`packages/core/src/dispatch/dispatcher.ts` 删掉整个方法：

```ts
  timeoutRemoteWorker(ticket: Ticket, reason: string): void {
    ...
  }
```

- [ ] **Step 3: 改 service 的装配**

`packages/core/src/service.ts` 删掉 `...(this.spawner.remote ? { onWorkerTimeout: ... } : {})` 这一行，以及 policy 里的 `workerTurnTimeoutMs: config.workerTurnTimeoutMs,`。

- [ ] **Step 4: 改配置**

`packages/core/src/index.ts` 删掉类型声明里的 `workerTurnTimeoutMs` / `backgroundJobLimitMs`（连同注释），删掉 `Schema` 里的 `workerTurnTimeoutMs: Schema.natural()...default(600_000)` 与 `backgroundJobLimitMs: Schema.natural()...default(1_800_000)`，并从 `CONFIG_GROUPS` 的「超时与巡检」里删掉这两个名字。

`packages/core/cordis.patch.yml` 删掉 `workerTurnTimeoutMs: 600000` 与 `backgroundJobLimitMs: 1800000` 两行。

- [ ] **Step 5: 修全部测试夹具与用例**

Run: `rg -l "workerTurnTimeoutMs|backgroundJobLimitMs|fail-ticket|timeoutRemoteWorker|onWorkerTimeout" packages`

- 所有 Config 字面量夹具里删掉 `workerTurnTimeoutMs` / `backgroundJobLimitMs` 两行；
- `tests/config.spec.ts` 删掉 `expect(parsed.workerTurnTimeoutMs).toBe(600_000)` 与 `expect(parsed.backgroundJobLimitMs).toBe(1_800_000)`；
- `tests/watchdog.spec.ts` 删掉 `describe('Watchdog turn limit')` 整段、policy 里的 `workerTurnTimeoutMs`、harness 里的 `onWorkerTimeout`（本任务尚未引入新字段）；
- `tests/dispatcher.spec.ts` 的「hands off a timed-out remote slot」用例（约 503-531 行）整段删除——它断言的正是被删掉的掐断行为；
- `tests/watchdog.spec.ts` 新增一条，锁住「已 dropped 的票不再重复追加报告」：

```ts
  it('says a drop once, not once per sweep', async () => {
    const h = harness()
    h.board.create(draft({ budget: { maxTurns: 30, wallMs: 1000 } }), T0)
    h.advance(2000)
    await h.watchdog.sweep()
    h.advance(5000)
    expect(await h.watchdog.sweep()).toEqual([])
    expect(h.board.get('tk-1')?.reports).toHaveLength(1)
  })
```

- [ ] **Step 6: 跑测试**

Run: `pnpm vitest run packages/core` （或 `pnpm -C packages/core test`）
Expected: PASS。若类型报错还指向 `fail-ticket` / `timeoutRemoteWorker`，说明 Step 1-4 有遗漏。

- [ ] **Step 7: 提交**

```bash
git add -A packages/core
git commit -m "refactor(core): 去掉按墙钟打断 worker 的超时与两条死配置"
```

---

### Task 2: 去掉 Super 回合掐断，`superTurnTimeoutMs` 改名 `commandTimeoutMs`

**Files:**
- Modify: `packages/core/src/watchdog/watchdog.ts:25-40,115-144`
- Modify: `packages/core/src/service.ts:219-220,337-343,351-356,1125,1462-1465`
- Modify: `packages/core/src/index.ts:92-95,240-249,347-358`
- Modify: `packages/core/cordis.patch.yml:126`
- Test: `packages/core/tests/watchdog.spec.ts`, `packages/core/tests/config.spec.ts`, 全部 Config 夹具

**Interfaces:**
- Consumes: Task 1 之后的 `WatchdogPolicy` / `WatchdogDeps`。
- Produces: `WatchdogPolicy` 去掉 `superTurnTimeoutMs`；`WatchdogAction` 去掉 `cancel-super`；`WatchdogDeps` 去掉 `superTurnStartedAt` 与 `cancelSuper`（保留 `superRunning`）；`Config.commandTimeoutMs` 取代 `superTurnTimeoutMs`。

- [ ] **Step 1: 改 watchdog**

1. `WatchdogPolicy` 删掉 `superTurnTimeoutMs`；
2. `WatchdogAction` 删掉 `{ kind: 'cancel-super'; readonly reason: string }`；
3. `WatchdogDeps` 删掉 `superTurnStartedAt` 与 `cancelSuper`；
4. `sweep()` 删掉整段 Super 超时判定（`const startedAt = ...` 到 `actions.push({ kind: 'cancel-super', reason })`）；
5. `apply()` 的 `case 'cancel-super': case 'stalled': case 'resumed':` 改成 `case 'stalled': case 'resumed':`。

- [ ] **Step 2: 改 service**

1. 删掉 `private lastWakeAt: number | undefined` 与其注释；
2. 删掉两处赋值 `this.lastWakeAt = Date.now()`（wake 路径与 `notifyForThreads`），连同 `notifyForThreads` 里那段解释它的注释；
3. `new Watchdog({...})` 里删掉 `superTurnStartedAt: () => this.lastWakeAt,` 与整个 `cancelSuper: (reason) => {...},`；
4. policy 里删掉 `superTurnTimeoutMs: config.superTurnTimeoutMs,`；
5. `runCommand` 里的 `AbortSignal.timeout(this.options.config.superTurnTimeoutMs)` 改成 `AbortSignal.timeout(this.options.config.commandTimeoutMs)`。

- [ ] **Step 3: 改配置名**

`packages/core/src/index.ts`：类型声明 `superTurnTimeoutMs` 改名为 `commandTimeoutMs`，注释改为「斜杠命令最久跑多久」；schema 同名改名（默认值仍 `900_000`，description 用 `命令超时`，comment 用 `斜杠命令和技能调用最多跑多久（毫秒）`）；`CONFIG_GROUPS` 的「超时与巡检」里把 `superTurnTimeoutMs` 换成 `commandTimeoutMs`。

`packages/core/cordis.patch.yml` 把 `superTurnTimeoutMs: 900000` 改成 `commandTimeoutMs: 900000`。

- [ ] **Step 4: 修测试**

Run: `rg -l "superTurnTimeoutMs|superTurnStartedAt|cancelSuper|cancel-super" packages`

- 所有 Config 夹具里 `superTurnTimeoutMs: 900_000` → `commandTimeoutMs: 900_000`；`config.spec.ts` 的断言同步改名；
- `tests/watchdog.spec.ts`：删掉 `describe('Watchdog super session')` 整段；harness 删掉 `superStartedAt` 参数、`superTurnStartedAt`、`cancelSuper` 与 `cancelled` 数组的返回值暴露；policy 删掉 `superTurnTimeoutMs`。

- [ ] **Step 5: 跑测试并提交**

Run: `pnpm vitest run packages/core`
Expected: PASS。

```bash
git add -A packages/core
git commit -m "refactor(core): 不再取消长跑中的 Super 回合，命令超时改名 commandTimeoutMs"
```

---

### Task 3: `retry` 接续被终止的票

**Files:**
- Modify: `packages/core/src/domain/model.ts:196-197`（新增 `budgetSince`）
- Modify: `packages/core/src/watchdog/watchdog.ts:18-23`
- Modify: `packages/core/src/dispatch/dispatcher.ts:282-327`
- Modify: `packages/core/src/tools/dispatch.ts:173-202`
- Test: `packages/core/tests/dispatcher.spec.ts`, `packages/core/tests/watchdog.spec.ts`

**Interfaces:**
- Consumes: `TicketBoard.update/end`、`Dispatcher.launch`、`Dispatcher.deps.spawner.spawn`、`ticketBudgetExhaustion`。
- Produces: `Ticket.budgetSince?: number`；`Dispatcher.retry(id, note?, reattach?)` 接受 `status === 'ended'` 的票并返回 `Ticket`。

- [ ] **Step 1: 写失败测试（dispatcher）**

在 `packages/core/tests/dispatcher.spec.ts` 的 `describe('Dispatcher cancel')` 之后新增：

```ts
describe('Dispatcher resume', () => {
  it('reopens a cancelled ticket and keeps its worker session', async () => {
    const h = harness()
    const first = await h.dispatcher.dispatch(request())
    const sessionId = first.ticket.workerSessionId
    const ended = await h.dispatcher.cancel(first.ticket.id, '先停一下')
    expect(ended.status).toBe('ended')
    const back = await h.dispatcher.retry(first.ticket.id, '接续：用户改主意了')
    expect(back?.status).toBe('open')
    expect(back?.ended).toBeUndefined()
    expect(back?.workerSessionId).toBe(sessionId)
    expect(back?.reports.at(-1)).toMatchObject({ kind: 'progress', text: '接续：用户改主意了' })
    expect(h.spawner.spawned.map((job) => job.existingSessionId)).toContain(sessionId)
  })

  it('restarts the budget clock so a resumed ticket is not demoted at once', async () => {
    const h = harness()
    const first = await h.dispatcher.dispatch(request())
    await h.dispatcher.cancel(first.ticket.id, '停')
    const back = await h.dispatcher.retry(first.ticket.id, '接续')
    expect(back?.budgetSince).toBeGreaterThan(first.ticket.createdAt)
  })
})
```

注意：`harness()` 的 spawner 假实现是否记录 `spawned` 数组需先读文件确认；若它只记 `settled`，把断言改成检查 `h.spawner.disposed` 之后的新 spawn 次数或补一个 `spawned` 收集数组。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/core/tests/dispatcher.spec.ts -t "Dispatcher resume"`
Expected: FAIL —— `retry` 返回 `undefined`（票据已 ended）。

- [ ] **Step 3: 给票据加预算基准字段**

`packages/core/src/domain/model.ts` 在 `deadline` 之后加：

```ts
  /** When this run of the budget started. A resumed ticket gets a fresh clock. */
  budgetSince: z.number().int().nonnegative().optional(),
```

`packages/core/src/watchdog/watchdog.ts` 的 `ticketBudgetExhaustion`：

```ts
export function ticketBudgetExhaustion(ticket: Ticket, now: number): string | undefined {
  const since = ticket.assignment?.startedAt ?? ticket.budgetSince ?? ticket.createdAt
  if (ticket.reports.filter((report) => report.at >= since).length >= ticket.budget.maxTurns) return 'turn budget exhausted'
  if (ticket.deadline !== undefined && now > ticket.deadline) return 'deadline passed'
  const clock = ticket.budgetSince ?? ticket.createdAt
  if (ticket.budget.wallMs > 0 && now - clock > ticket.budget.wallMs) return 'time budget exhausted'
}
```

- [ ] **Step 4: 放宽 `retry`**

`packages/core/src/dispatch/dispatcher.ts` 的 `retry` 开头改成：

```ts
  async retry(id: string, note = 'worker restarted', reattach = false): Promise<Ticket | undefined> {
    const { board, pool } = this.deps
    const ticket = board.get(id)
    if (!ticket) return undefined
    // Already live: a retry must never run a second worker beside the first.
    if (this.controllers.has(id) || this.remoteCancellations.has(id)) return ticket
    // A cancelled ticket is resumable on purpose: the id, the history, the
    // acceptance criteria and the worker session are all still there, and
    // throwing them away because somebody said "stop for now" is how a person
    // ends up re-typing the same request.
    if (ticket.status === 'ended') {
      board.update(id, (current) => ({
        ...current,
        status: 'open',
        ended: undefined,
        budgetSince: this.now,
        assignment: { status: 'queued', slot: false },
        heartbeatAt: this.now,
        reports: [...current.reports, { kind: 'progress', text: note, at: this.now }],
      }), undefined, this.now)
    } else if (ticket.clarificationDelivery !== undefined) {
      if (!pool.waiting.includes(id) && !pool.holds(id)) await this.deliverClarification(ticket, true)
      return board.get(id)
    }
```

其余分支保持原样，但把后面 `if (ticket.clarificationDelivery !== undefined) {...}` 段从原位置删掉（已并入上面）；`pool.acquire` 之前的 `const grant` 段不变。

- [ ] **Step 5: 冷续失败时退化到新 worker**

在 `launch` 的 `catch` 里，对「会话不可续」这一种失败先清掉 `workerSessionId` 再起一次：

```ts
    } catch (error: unknown) {
      if (this.controllers.get(ticketId) !== controller) return
      // A session that cannot be rebuilt is not a ticket that cannot run:
      // drop the pointer and let the same task start a fresh worker.
      const current = board.get(ticketId)
      if (!resumable(error) && current?.workerSessionId !== undefined && !spawner.remote) {
        board.update(ticketId, (t) => ({ ...t, workerSessionId: undefined }), undefined, this.now)
        this.controllers.delete(ticketId)
        await this.launch(ticketId)
        return
      }
      ...原失败处理...
```

- [ ] **Step 6: 改工具文案**

`packages/core/src/tools/dispatch.ts` 的 `retryTool`：description 改成「重跑或接续一张票。票被叫停、下属丢了、或要按原任务再来一次时用它——原票号、历史回报、验收标准和下属会话都保留。不要另派票。」；`not-retryable` 的 message 改成「这张票不存在，没法重跑。」；默认 note 改成 `'接续：按原任务再跑一次'`。

- [ ] **Step 7: 跑测试并提交**

Run: `pnpm vitest run packages/core`
Expected: PASS（Task 1/2 的既有用例不回归）。

```bash
git add -A packages/core
git commit -m "feat(core): 票据被叫停后可以接续，接续时重置预算基准"
```

---

### Task 4: 终止时告知 Super

**Files:**
- Modify: `packages/core/src/watchdog/watchdog.ts`
- Modify: `packages/core/src/dispatch/dispatcher.ts`（`cancel` / `cancelRemote` 触发 `onTerminated`）
- Modify: `packages/core/src/service.ts:311-356,1208-1230`
- Test: `packages/core/tests/watchdog.spec.ts`

**Interfaces:**
- Consumes: Task 3 的 `retry`。
- Produces: `Watchdog.noteTerminated(ticket: Ticket, reason: string): void`；`WatchdogDeps.announceTerminated: (terminations: readonly { ticket: Ticket; reason: string }[]) => void`；`DispatcherDeps.onTerminated?: (ticket: Ticket, reason: string) => void`。

- [ ] **Step 1: 写失败测试**

`packages/core/tests/watchdog.spec.ts` 新增：

```ts
describe('Watchdog terminations', () => {
  it('tells Super once about a ticket that was stopped', async () => {
    const h = harness()
    h.board.create(draft(), T0)
    h.board.end('tk-1', 'person', '先停一下', T0)
    h.watchdog.noteTerminated(h.board.get('tk-1')!, '先停一下')
    await h.watchdog.sweep()
    expect(h.terminated).toEqual([[{ id: 'tk-1', reason: '先停一下' }]]);
    h.advance(5000)
    await h.watchdog.sweep()
    expect(h.terminated).toHaveLength(1)
  })

  it('waits for a busy Super instead of interrupting it', async () => {
    const h = harness({ superRunning: true })
    h.board.create(draft(), T0)
    h.board.end('tk-1', 'person', '停', T0)
    h.watchdog.noteTerminated(h.board.get('tk-1')!, '停')
    await h.watchdog.sweep()
    expect(h.terminated).toEqual([])
  })
})
```

harness 里补 `terminated: { id: string; reason: string }[][]` 收集（`announceTerminated` 里 push `terminations.map(({ ticket, reason }) => ({ id: ticket.id, reason }))`）。

- [ ] **Step 2: 运行确认失败**

Run: `pnpm vitest run packages/core/tests/watchdog.spec.ts -t "Watchdog terminations"`
Expected: FAIL —— `noteTerminated` 不存在。

- [ ] **Step 3: 实现 watchdog 侧**

`Watchdog` 加字段与方法：

```ts
  /** Tickets stopped since the last announcement, keyed so a repeat adds nothing. */
  private readonly terminated = new Map<string, { ticket: Ticket; reason: string }>()

  /** Record a ticket that stopped, to be announced when Super is free. */
  noteTerminated(ticket: Ticket, reason: string): void {
    this.terminated.set(ticket.id, { ticket, reason })
  }
```

`sweep()` 末尾（`nudge` 之后）加：

```ts
    if (this.terminated.size > 0 && !this.deps.superRunning()) {
      const stopped = [...this.terminated.values()]
      this.terminated.clear()
      this.deps.announceTerminated(stopped)
      actions.push({ kind: 'wake-super', ticketIds: stopped.map(({ ticket }) => ticket.id) })
    }
```

`WatchdogDeps` 加 `readonly announceTerminated: (stopped: readonly { ticket: Ticket; reason: string }[]) => void`。

- [ ] **Step 4: dispatcher 上报终止**

`DispatcherDeps` 加 `readonly onTerminated?: (ticket: Ticket, reason: string) => void`；`cancel` 与 `cancelRemote` 在 `return board.end(...)` 之前取返回值再回调：

```ts
    const stopped = board.end(id, by, reason, this.now)
    this.deps.onTerminated?.(stopped, reason)
    return stopped
```

- [ ] **Step 5: service 接两条线**

1. `new Dispatcher({...})` 加 `onTerminated: (ticket, reason) => this.watchdog.noteTerminated(ticket, reason),`——注意 watchdog 在 dispatcher 之后才构造，回调是闭包，运行时才取值，安全；
2. `new Watchdog({...})` 加 `announceTerminated: (stopped) => this.announceTerminated(stopped),`；
3. 新增私有方法，文案只讲三件事：

```ts
  private announceTerminated(stopped: readonly { ticket: Ticket; reason: string }[]): void {
    const lines = stopped.map(({ ticket, reason }) => ticket.id + '（' + ticket.goal + '）停了：' + reason)
    const threads = new Map<string, ThreadRef>()
    for (const { ticket } of stopped) {
      for (const { thread, contextOnly } of ticket.threads) {
        if (!contextOnly) threads.set(replyAddress(thread), thread)
      }
    }
    this.notifyForThreads(
      '<notice>这些票停了：' + lines.join('、') + '。要接着做就用 super110_retry 接续（原票号、历史回报和下属会话都保留）；确实不做了就用 super110_reply 告诉人。</notice>',
      '票据已停 ' + stopped.map(({ ticket }) => ticket.id).join('、'),
      [...threads.values()],
    )
  }
```

- [ ] **Step 6: watchdog 的 `demote` 也走告知**

`apply()` 的 `case 'demote'` 在写完报告后加：`this.noteTerminated(board.get(ticket.id) ?? ticket, action.reason)`。

- [ ] **Step 7: 跑全绿并提交**

Run: `pnpm check`
Expected: PASS。

```bash
git add -A packages/core
git commit -m "feat(core): 票据停止时告知 Super，并提示可以接续"
```

---

## Self-Review

- 规格覆盖：设计 §1 → Task 1/2；§2 → Task 3；§3 → Task 4；§不做的事 → Task 1 Step 5 的「已 dropped 不重复报告」用例。
- 类型一致：`budgetSince` 在 model / watchdog / dispatcher 三处同名；`noteTerminated` / `announceTerminated` / `onTerminated` 三处签名一致。
- 无占位符：每条实现步骤都给了可粘贴代码；不确定处（harness 是否记录 `spawned`）已注明先读文件再定断言。