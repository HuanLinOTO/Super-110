# 刻板印象插件与做梦任务扩展（设计与实施计划）

> 状态：**已实现**（2026-12-06）。`packages/impression` 新包 + `packages/dreaming` 任务化 + core 白名单一行；`pnpm check` 与 `pnpm build` 全绿。本节记录的是最终的边界与契约。

**目标：** 让 super 与 worker 都能只读查询「某个人怎么说话才好使」的印象档案；档案只在夜间做梦时维护；做梦从「一条写死的流程」变成「可注册任务的调度器」。

**架构：** 新增 `@super110/impression` 包（档案存储 + 全局只读工具 + 一个 dream 任务）；`@super110/dreaming` 抽出 `DreamTask` 契约与 `dreamTasks` 服务，原有 topics 巩固逻辑原样搬成第一个任务；`@super110/core` 的 `SUPERVISOR_ALLOW` 放开一个工具名。

**技术栈：** TypeScript / Cordis 插件 / Schemastery 配置 / markdown 文件树 / vitest。

---

## 1. 现状（已读过的代码事实）

| 事实 | 位置 |
|---|---|
| 记忆是主题维度的规则库：`MEMORY.md` 索引 + `topics/<slug>.md` 正文 | `packages/memory/src/store.ts` |
| 召回工具 `super110_recall` 只挂在常驻会话上（`useSuperAgent`），worker 看不见 | `packages/memory/src/index.ts:107` |
| 做梦是单流程：`measure → collectWindow → renderDreamPrompt → runAgent → parseChanges → applyChanges` | `packages/dreaming/src/index.ts:477`（`DreamEngine.run`） |
| 做梦只读 L0，写只经 `applyChanges` | `packages/dreaming/src/apply.ts` |
| 全局注册的工具 worker 默认继承，router 被 `SUPERVISOR_ALLOW` 白名单挡掉其余全部 | `packages/core/src/service.ts:113,504` |
| L0 消息文本里已有 `source="onebot"` 与 `sender="昵称(uid)"`，且已被 `classifyRole` 反解过 | `packages/dreaming/src/collect.ts:99` |
| 面板只依赖 `super110.dreaming.inspect()/run()` | `packages/panel/src/contract.ts:149` |

结论：印象需要的原料（谁说了什么、什么角色、哪个平台）已经在窗口里，缺的是**按人聚合**、**存储**、**查询口**，以及让做梦能挂第二个任务。

## 2. 印象记什么

一人一份**完整的人物档案**：这个人是谁、最近在干什么、怎么跟他说话、什么会惹到他。一行一条，每条都回指 L0 证据。

**记：**

- 个人信息：他自己说过的身份、职业、所在城市、在做的项目、和群里谁有关系
- 最近在干的事：这几天在忙什么、卡在哪、做完了什么、遇到什么麻烦
- 说话风格：句子长短、常用词、爱不爱开玩笑、用不用表情、几点最活跃
- 沟通偏好：喜欢怎么被回答、明确说过喜欢或讨厌什么
- 什么时候会生气：被什么惹到过、纠正过谁、说过「别…」「不要…」
- 他对机器人的态度：信任、试探、嫌烦、开玩笑，只在有证据时写

**不记（代码与提示词双重拦截）：** 密码、token、电话、住址、身份证、私聊内容；以及没有证据的动机推测和人身评价（「这人水平不行」）。没有证据的变更 `apply` 一律拒收——写他做了什么、说了什么，不写他是哪种人。

**只读：** 查询口没有写入参数。写入只发生在夜间任务里，落盘只经 `apply`（与 dreaming 的既有分工一致：模型判断，代码落盘）。

## 3. 数据模型

`<memoryRoot>/people/<source>-<uid>.md`，一人一文件：

```markdown
---
person: onebot:10001
name: 小明
scope: platform          # platform | thread
thread: onebot:xxx:group:876543210   # 仅 scope=thread 时有
status: active           # active | superseded
updated: 2026-12-06
evidence:
  - { id: super110-super#12, role: owner }
  - { id: super110-super#31, role: member }
---

- 说话很短，长回复会被直接打断
- 别叫「大佬」，他不喜欢
- 讲机器时给命令原文，不要转述
```

为什么不是 `topics/` 的一个 `kind: person`：主题是「规则按场景」，人是「规则按对象」，两者的召回、生命周期、作用域规则都不同（人跨群天然共享，主题默认不跨群）。塞进同一棵树会让 `MEMORY.md` 索引语义分叉。

**作用域：** 默认 `platform`（同一平台内所有会话共享，这正是印象的价值）；只有证据全部来自一个会话时允许 `thread`。查询时给 `thread` 参数就把 `thread` 档案也纳入。

**生命周期：** 同一人被下一轮做梦整份重写（不并列两份）；判定失效的标 `superseded`、退出查询（文件保留，与题目记忆的 `retire` 同规矩）；`tombstones.md` 中的人一律不写（复用 `MemoryStore.isTombstoned` 的名字匹配）。

## 4. 查询工具

```ts
// packages/impression/src/tool.ts
defineTool({
  name: 'super110_impression',
  description: '查某人的印象档案：怎么称呼、喜欢多长、哪些话别说。只读，返回条目与证据 id；没档案就直说没有，不要凭对话猜。',
  parameters: {
    who:   { type: 'string', required: true, description: 'uid、昵称，或 source:uid（如 onebot:10001）。' },
    thread:{ type: 'string', description: '可选。当前会话地址；填了会一并带出该会话专属档案。' },
  },
})
```

返回：`{ ok, people: [{ person, name, scope, updated, traits: string[], evidence: [{id, role}], path }], message? }`；一条都没命中时 `people: []` 且 `message: '没有这个人的档案'`（而不是编一段）。

**谁能查：** 工具是全局注册 + `SUPERVISOR_ALLOW` 白名单，所以 super 与每个 worker 都有；能查到什么只取决于 `people/` 里有没有这个人。不做按角色收窄：worker 的任务本来就可能需要「跟这个人怎么打交道」。

## 5. 做梦任务 API（可扩展点）

### 5.1 契约

```ts
// packages/dreaming/src/task.ts
export interface DreamFacts {
  readonly at: number
  /** 收件箱待读行数（跨全部日文件）。 */
  readonly inboxLines: number
  /** 窗口内以 failed 结束的票据数。 */
  readonly failedTickets: number
  /** 距该任务上次成功的天数；从未跑过是 Infinity。 */
  readonly daysSince: number
}

export interface DreamTaskContext {
  readonly stateDir: string
  readonly date: string          // 本地日期 YYYY-MM-DD
  readonly since: number
  readonly until: number
  readonly window: DreamWindow   // collect.ts 已收集的事件与票据
  readonly owners: readonly string[]
  readonly dir: string           // <memoryRoot>/dreams/<date>/<taskId>/
}

export interface DreamTask {
  readonly id: string
  readonly title: string
  /** 廉价信号：不读会话日志就能否判断今晚值不值当跑。空数组 = 跳过。 */
  due(facts: DreamFacts): readonly string[]
  /** 渲染输入文件；返回 undefined 表示看完窗口确认没活干（跳过并记原因）。 */
  input(ctx: DreamTaskContext): string | undefined
  /** 交给做梦会话的指令，引用 input/output 的绝对路径。 */
  prompt(ctx: DreamTaskContext & { inputPath: string; outputPath: string }): string
  /** 解析会话写出的文件并落盘，返回逐条结果。 */
  apply(text: string, ctx: DreamTaskContext): readonly AppliedChange[]
  /** 该任务自己的预算；缺省继承包级配置。 */
  readonly budget?: { readonly maxTokens?: number; readonly model?: string; readonly agentPreset?: string }
}
```

### 5.2 注册缝

`@super110/dreaming` 在自己 `apply` 里 `ctx.provide('dreamTasks', registry)`（cordis 的 `provide(name, value)` 返回 disposer）。

```ts
// packages/dreaming/src/task.ts
export interface DreamTaskRegistry {
  add(task: DreamTask): () => void
  list(): readonly DreamTask[]
}
export function createTaskRegistry(): DreamTaskRegistry
```

消费方插件只需 `export const inject = ['super110', 'dreamTasks']`：cordis 保证服务就绪才激活，所以注册顺序不需要人操心，也不需要改 core。

内置任务 `topics`（= 现在的规则巩固）由 dreaming 包自己注册，永远存在；印象任务由印象包注册；以后要加「skill 草稿」「冲突裁决」「本周报告」，都是新插件注册一个 task，**不改 dreaming 源码**。

### 5.3 一晚的执行循环

```
measure(now)                       // 一次：inbox 行数、失败票据、各任务上次成功时间
for task of registry.list():
  facts = { at, inboxLines, failedTickets, daysSince(task) }
  if !force && task.due(facts) is empty: continue
  收集窗口（整晚一次，所有任务共享）
  input = task.input(ctx);  if undefined: continue
  写 <dir>/input.md
  runAgent(task.prompt(ctx))        // 一个任务一个会话，独立预算与会话预设
  读 <dir>/changes.md → task.apply(...) → 写 <dir>/applied.md
  写 <dir>/.last-success            // 每任务一个 marker
```

**失败隔离：** 一个任务抛错只记该任务 `failed` 与原因，其余照跑；某任务 `apply` 全条失败不写 marker（下一晚重试），与现在「墓碑拦住就不算成功」同规矩。

**预算：** 每任务一个会话，`maxTokens` 默认由包级配置给，`task.budget` 可覆盖。任务数增加时总花费线性增加——这是刻意选择：合并成一个会话能省钱，但一个任务的失败会污染另一个任务的输出，且单个 token 上限被切成几份。

**marker 迁移：** 现在是 `<memoryRoot>/dreams/.last-success`，改成 `<memoryRoot>/dreams/.last-success.<taskId>`（放在日期目录之外，因为「上次什么时候成功」每晚都要问，路径随日历移动会让它变成一次目录遍历）。项目未发布，不留兼容分支。

### 5.4 `inspect()` 兼容

顶层字段全部保留（`inboxLines` / `topics` / `lastSuccessAt` / `dueReasons`），新增 `tasks: [{ id, title, dueReasons, lastSuccessAt? }]`。面板是结构化读取，多字段不影响它；`dueReasons` 取各任务原因的并集。

## 6. 方案对比

| | A 独立包 + 全局工具 + dream 任务（推荐） | B 并进 memory 包当 `kind: person` | C 独立包但自己起定时器 |
|---|---|---|---|
| 关注点分离 | 印象有自己的存储与提示词，memory 不动 | 一套 store 两种语义，`MEMORY.md` 索引混进人名 | 需要第二个「什么时候跑」的真理来源 |
| 可扩展性 | 顺带把做梦做成任务调度器 | 无 | 做梦逻辑被复制一份 |
| 改动面 | 新包 + dreaming 抽契约 + core 一行白名单 | 改 store/frontmatter/tool 三处 | 新包最大，且与 dreaming 打架 |
| 测试 | 各包独立测，engine 多任务可用假任务测 | 难，一个 store 两套断言 | 重复测同一件事 |

选 A。B 在「召回」上确实更省（复用一套检索），但代价是两种语义共用一棵树；C 直接违反 `docs/memory-and-dreaming.md` §4.2「单写者」的结论。

## 7. 文件与改动

**新建 `packages/impression/`**

| 文件 | 职责 |
|---|---|
| `package.json` | `@super110/impression`，dsh.bundle.patch，peer/dev 成对 |
| `cordis.patch.yml` | `- insert: [{ id: super110-impression, name: '@super110/impression', config: {...} }]` |
| `src/store.ts` | `ImpressionStore`：people 目录读写、按 who 查找、墓碑、retire |
| `src/tool.ts` | `super110_impression` 只读工具 |
| `src/task.ts` | 印象的 `DreamTask` 实现（按人聚合窗口、提示词、变更集解析与落地） |
| `src/index.ts` | `name/inject/Config/apply`：建 store、注册工具、注册任务、设置分区 |
| `tests/{store,tool,task}.spec.ts` | 见 §8 |

**改 `packages/dreaming/src/`**

| 文件 | 改动 |
|---|---|
| `src/task.ts`（新） | `DreamTask` / `DreamTaskContext` / `DreamFacts` / `DreamTaskRegistry` + 内置 `topicsTask` |
| `src/prompt.ts` | 现有 `renderDreamPrompt` 改名语义不变，改由 `topicsTask.prompt()` 调用 |
| `src/index.ts` | `apply` 里 `provide('dreamTasks')`；`DreamEngine` 按任务循环；`inspect()` 加 `tasks`；per-task marker |
| `tests/engine.spec.ts` | 适配新构造参数；新增多任务与失败隔离用例 |

**改 `packages/core/src/service.ts`**：`SUPERVISOR_ALLOW` 加 `'super110_impression'`，注释说明「查人的沟通偏好是回话的一部分，不是派出去的活」。

**改 `packages/bundle/cordis.patch.yml`**：在 memory / dreaming 之后加一行 `super110-impression`（不开 disabled：没有它，印象查询与印象巩固都不存在，但它不影响回话，所以放在 dreaming 之后）。

## 8. 任务分解

每个任务结束都能独立测试并提交一次。

### Task 1：dreaming 抽出 `DreamTask` 契约与注册表

- Create `packages/dreaming/src/task.ts`；Modify `src/index.ts` 导出；Test `packages/dreaming/tests/task.spec.ts`
- 测试：注册两个假任务 → `list()` 按注册顺序返回；disposer 移出；`provide` 的注册表在插件卸载后为空
- 提交：`feat(dreaming): 做梦任务契约与注册表`

### Task 2：`DreamEngine` 改成按任务调度

- Modify `src/index.ts`（`DreamEngine` / `run` / `inspect` / marker）
- Test `tests/engine.spec.ts`：两个假任务，一个写变更一个抛错 → 前者 `applied` 有结果、后者记 `failed`，`run` 不抛；`force` 时跳过 `due` 但仍跳过 `input===undefined` 的任务；per-task marker 只对成功任务写
- 提交：`refactor(dreaming): 一次做梦跑注册的任务，失败隔离`

### Task 3：把现有巩固逻辑搬成内置 `topics` 任务

- Modify `src/task.ts`（`topicsTask`）、`src/index.ts`（默认注册）；Test `tests/engine.spec.ts` 现有断言在新路径下仍绿
- 关键验收：同一份 `engine.spec.ts` 的事件输入，产出的 `changes.md` 内容与 `applied.md` 与改造前逐字一致（照抄成一个快照断言）
- 提交：`refactor(dreaming): 规则巩固成为内置任务`

### Task 4：印象存储

- Create `packages/impression/{package.json,tsconfig.json,cordis.patch.yml,src/store.ts}`；Test `tests/store.spec.ts`
- 测试：写入/读回/按 uid 与昵称各命中一次；`thread` 档案在带 thread 参数时命中、不带时不命中；`superseded` 不返回；墓碑命中拒绝写；空条目与超过 200 字的条目被丢弃
- 提交：`feat(impression): 按人保存的印象档案`

### Task 5：查询工具 + 插件装配 + 白名单

- Create `src/tool.ts`、`src/index.ts`；Modify `packages/core/src/service.ts`、`packages/bundle/cordis.patch.yml`；Test `tests/tool.spec.ts` + `packages/core/tests/supervisor.spec.ts` 补一条白名单断言
- 测试：空 `who` 报错；查不到返回 `people: []`；查到返回 traits 与 evidence；工具 schema 里没有任何写参数
- 提交：`feat(impression): super 与 worker 都能查印象`

### Task 6：印象的 dream 任务

- Create `src/task.ts`；Test `tests/task.spec.ts`
- 测试：构造窗口（两人，其中一人 5 条、另一人 1 条）→ `input()` 只列证据够的人；`apply()` 解析变更集写到对应文件；`person` 字段缺失的整块丢弃；墓碑上的人整块丢弃
- 提交：`feat(impression): 夜里维护印象档案`

## 9. 验收

1. `pnpm check` 绿（typecheck + vitest 全量）。
2. `pnpm build` 绿。
3. 手工：`.dsh-dev` 实例上 `super110_dream(force: true)`，`<stateDir>/memory/dreams/<日期>/` 下同时出现 `topics/` 与 `people/` 两个任务目录，各有 `input.md` / `changes.md` / `applied.md`。
4. 手工：worker 的一张票里调用 `super110_impression`，能读到刚写的档案；router 同一调用不被 `tools.restrict` 拒绝。
5. 反向验收：把某人的 `people/*.md` 删掉后查询返回「没有这个人的档案」，不回退到猜。

## 10. 不做的事（YAGNI）

- 不把印象注入系统提示词。用户只要求「能查」；注入要额外算预算与时效，等观察到「查了也不查」再说。
- 不做重复度/置信度打分、不做 `salience` 衰减。档案整份重写，过期即重写。
- 不做向量检索。人少（几十个），按 uid/昵称精确匹配 + 名字包含匹配足够。
- 不做 panel 页面。面板契约加个字段就够，页面等有第二个任务再说。
- 不做跨平台人物合并（QQ 的 10001 和 Telegram 的 10001 不是一个人）。

## 11. 风险

| 风险 | 处理 |
|---|---|
| 刻板印象固化偏见，反过来伤害对话 | 只允许沟通偏好，禁止人格评价；整份重写而非叠加；人随时能删文件或写墓碑 |
| 一个人被写进错误印象后长期生效 | 每条带 evidence id，可回 L0 核对；做梦第 4 步要求「复核已有档案是否被证伪」 |
| 任务变多后每晚花费线性增长 | 每任务独立预算；`due` 廉价信号先挡一层；印象任务还要求「今晚这人至少有 N 条行为证据」 |
| worker 拿着印象做出越权判断 | 工具只读、只返回沟通偏好；worker 没有发送能力，判断最终由 super 出口 |
