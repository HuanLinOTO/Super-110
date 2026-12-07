# 票据超时与接续设计

> 状态：已批准（2026-12-07）。实现计划见 `docs/plans/2026-12-07-ticket-resume.md`。

## 问题

两张票的生死由墙钟决定：`workerTurnTimeoutMs` 打赢了就 `fail-ticket` 并打断 worker，`superTurnTimeoutMs` 打赢了就取消 Super 正在进行的回合。两条都在生产里打断过真实工作，而且打断之后没有任何人能把票接起来——`retry` 只接受 `status === 'open'`，`cancel` 会把票置为 `ended`，于是「票号还在、历史还在、会话还在，但没人能用它们」。

## 决定

### 1. 去掉两处强制掐断

| 删除项 | 面 |
| --- | --- |
| `workerTurnTimeoutMs` 整条链路 | `fail-ticket` 动作与 apply 分支、`WatchdogPolicy.workerTurnTimeoutMs`、`WatchdogDeps.onWorkerTimeout`、`Dispatcher.timeoutRemoteWorker`、config 字段与 `cordis.patch.yml` 行 |
| `superTurnTimeoutMs` 的回合掐断 | `cancel-super` 动作、`superRunning`/`superTurnStartedAt`/`cancelSuper` 中的后两者、`Service.lastWakeAt` |
| `backgroundJobLimitMs` | 死配置：`src` 内无消费者 |

保留的观测（都不掐断）：`heartbeatTimeoutMs` 的 `note`、`workerStallTimeoutMs` 的 `stalled`/`resumed`、`budget`/`deadline` 的 `demote`。

`superTurnTimeoutMs` 唯一的正当用途是斜杠命令的 `AbortSignal.timeout`，改名为 `commandTimeoutMs`，不再假装它管 Super 回合。

删完之后「票停了」只有三种来源：worker 自己结算（ready/failed/blocked）、人调 `super110_cancel`、进程重启时的 `recover()`。

### 2. `retry` 变成接续

`Dispatcher.retry` 接受 `status === 'ended'` 的票：清 `ended`、状态回 `open`、追加一条 `progress` 报告写明接续原因，再走已有的 `pool.acquire({ fromPerson: true })` + `launch()`。原票号、`goal`、`plan`、`reports`、`threads`、`workerSessionId` 全部保留。

- 本地票：`launch` 用 `existingSessionId` 冷续同一个 worker 会话。
- 远端票：`remoteWorkerAttempt + 1`，新 attempt。
- 预算基准刷新：票据新增 `budgetSince?: number`，接续时置为当前时刻；`ticketBudgetExhaustion` 的 `wallMs` 用 `budgetSince ?? createdAt`。`maxTurns` 已按 `assignment.startedAt` 统计，接续后自然重置。
- 冷续失败（`NOT_RESUMABLE`）：清掉 `workerSessionId` 再启动一次新 worker，仍失败才记 `failed`。

### 3. 终止时告知 Super

`Watchdog.noteTerminated(ticket, reason)` 记一笔；`sweep` 在 Super 空闲时把未告知的终止票一次性交出去（`announceTerminated`），繁忙则留到下一轮，同一张票只说一次。触发点：`Dispatcher.cancel`（本地与远端）结束票据后，以及 watchdog 自己把票 `demote` 成 `dropped` 时。

文案只讲三件事：票号、为什么停、要接着做就用 `super110_retry`。

## 不做的事

- `demote` 语义不变：它不打断 worker，只是把决定交给人。只修掉「同一张已 `dropped` 的票每轮巡检重复追加报告」的刷屏。
- 不给取消加「软停/硬停」区分：取消仍然是取消，接续是随后由 Super 做的决定。

## 验收

- 源码里不再有「按墙钟打断 worker 或取消 Super 回合」的路径。
- 被 `cancel` 的票可以 `retry` 回 `open` 并继续用原 worker 会话，预算重新计时。
- 票被终止后 Super 收到一次告知，多张票合并成一条，繁忙时推迟。
- `pnpm check` 绿。