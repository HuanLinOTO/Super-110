# 架构

## 一句话

一个常驻的 **Super 会话**接所有人的话，把需要动手的活派给隔离的 **worker**，自己从不干活。

## 为什么切成两条命

单个 ReAct 循环撑不住「连续 / 高效 / 主动 / 持久」这四条。要同时满足它们，**及时回话的人**和**长任务执行的活**必须是两个 agent，各有自己的 turn。这不是性能优化，是能力边界：

- 用户插话时，Super 的 turn 会被取消（queued 输入保留），它立刻回话；
- 同一条消息不会取消 worker —— 派活时给 worker 的 cancel 信号是**该票据自己的 AbortController**，永远不是工具调用的 `exec.signal`。

## 四个概念

| 概念 | 是什么 | 关键约束 |
|---|---|---|
| `Trigger` | 一条归一化入站事件 | `id` 是幂等键：同一条平台消息投两次只算一次 |
| `ThreadRef` | 会话地址，**带源身份** | `threadKey` = `source/instance/channel:id`；同一个数字 id 在群和私聊里是两回事 |
| `Ticket` | 一张票：目标 + 状态 + 预算 + 订阅的会话 | 每次改动 `revision` +1，compare-and-set 防丢写 |
| `Report` | worker 对票据的一次交代 | `progress/ready/blocked/failed/dropped`；「在等人」只能来自结构化字段，不从文本猜 |

其余一概复用 DSH：待答问题是 `ctx.userQuestions`，后台工作是 `ctx.jobs`，长文本落盘是 `ctx.spillStore`，检索是 `ctx.sessionQuery`，压缩是 `ctx.compaction`。

## 入站的一次完整路径

```
平台事件
  ↓ adaptor-<平台>（归一化：平台的形状 → 文本 + 附件 + addressed + origin）
      onebot：CQ 码 / 消息段，WebSocket 推过来
      telegram：Update + entities，长轮询取回来
  ↓ Orchestrator.ingest
      ├─ origin === 'bot'                  → 丢（防自激）
      ├─ 已见过的 trigger id                → 丢（重连重放）
      ├─ 名单挡掉（白名单：不在名单里；黑名单：在名单里）→ 丢（不替没请它的群干活）
      │    条目可以写成 platform:id，两个平台同号也不互相冒充
      ├─ 该会话有 open 票据                 → 扇出给那个 worker（Super 也照常接话）
      └─ 其余
           ├─ 源说「没在叫我」               → 丢（ambient）
           └─ Super 正在跑？
                ├─ 是 → cancel({kind:'user'}, {keepInbox:true}) → followup
                └─ 否 → followup
```

Follow-up 自带上下文：`<msg source=… channel_id=… sender="昵称(uid)" …>文本</msg>`。Super 共享一个会话，**这条标签是它唯一能分辨「谁在哪个群说的」的东西**。

### 谁算在叫机器人，由适配器回答

「这条消息是不是在跟我说话」内核答不了：一半平台把「回复了机器人发的那条」当作叫它，而哪几条是机器人发的，只有那个 source 自己记着。所以它在契约上是 `Source.admits(trigger)`，不是内核里的一条规则。

各家的证据都在归一化那一刻的原生字段里——telegram 的 `reply_to_message.from.id`、discord 的 `referenced_message`、feishu 的 `parent_id`、matrix 的 `quotedFromSelf`、onebot 的 `replyTo` 命中自己发过的 id——所以多数 source 归一化时就把 `addressed` 算好了，内核在没人回答时读这个字段。只有答案依赖「我在 ingest 那一刻记过什么」的 source 才实现 `admits`：slack 的线程回复只带根消息的 `ts`、不带作者，唯一的证据是进程自己发过那一条——今天只有它需要。

`admits` 抛错时内核记一条 warn 并退回 `addressed`——一条坏掉的准入规则不该让人说的那句话消失。

## 出站的一次完整路径

**发到哪个会话**不是「最后说话的那个群」这么简单：Super 一个会话同时承载多个群，两条消息并行时「最近」等于掷硬币。所以每条入站消息带 `reply_to`，reply 工具在**不止一个会话待回复时拒绝省略 `to`**，把候选列给模型。详见 [STATUS.md](STATUS.md#回话发到哪个群三个状态)。

```
Super 调 super110_reply
  ↓ ReplyOrchestrator.send
      └─ 空（既没有 text 也没有 attachments）→ 拒
  ↓ SourceRouter.deliver（按 thread 的源身份找 Source）
  ↓ Source.deliver（节流 + 记录自己发的 message_id）
```

模型自己输出的正文**不发**。没有「过程卡片」（合并转发节点）。

**出站不设长度上限**。曾经有一条「超 200 字必须转图、超 60 字拒发」的阶梯，它把一种 IM 的说话习惯写成了所有信道的规矩：GitHub 的评审意见要成段，用聊天窗口的规矩去量它，等于禁止它有用。说多少话是这段对话的性质，模型看得见，这一层看不见。要发长文就发长文，要出图就用 `md2img` 出图，两件事都不是规矩。

**被叫醒之前发生了什么**由 source 的读侧补齐：`Source.message(id)` 解析引用（`get_msg`），`Source.history(thread, n)` 带回上文（`get_group_msg_history` / `get_friend_msg_history`）。两条都是可选的，读不到时降级成「引用了一条我读不到的消息」或干脆不带上文——不能因为读不到就让人的消息进不来。合并转发同样在 `Source.forward(id)` 上，由 `super110_forward` 按需展开：它默认不展开，因为一张合并转发常有几十条，自动塞进每条 prompt 是拿便宜当免费。

## 派活与结算

```
super110_dispatch
  TicketBoard.create（revision 1）
  WorkerPool.acquire（容量 + 1 个保留给人 + priority）
  ├─ 没槽 → assignment = queued，入队
  └─ 有槽 → Dispatcher.launch
        AbortController（票据自己的）
        ctx.subagents.startActivation({ provider:'spawn', agentPreset:'super110-worker', delivery:'caller' })
        ↓ worker 结束
        outcomeOf(stopReason)：只有 completed 算 ready
        TicketBoard.report + assignment = ended
        WorkerPool.release → 顺位启动下一张
```

**为什么必须 `provider:'spawn'`**：它是唯一接受独立 `agentPreset` 的后端。`fork` 会继承父的组装，worker 就得到和 Super 一样的工具集 —— 正好反了。worker preset 里有 bash/fs/web/jobs，**没有任何发送工具**。

### worker 打开在哪个目录

一个共用的工作区（`workerWorkspace`，留空是 `<stateDir>/workspace`），不是每票一个目录。理由是票不知道自己需要哪个仓库，而把「需要什么」写成配置只会让配置去猜；worker 到了那里自己 `git clone`，改完留在原地。共用也意味着两张票会撞在一起——这正是要的：撞了就能看见对方的改动，跟两个人撞在同一个分支上一样。

Super 的客户区是 `<stateDir>/super`，两者都在仓库外面。默认不把宿主仓库挂进来，是因为群里任何一个人都能让这机器人派活，而它默认不该有权限动操作员的代码；要让它改某个仓库，就把那个仓库拉到工作区里，或者把 `workerWorkspace` 指过去。

## 调度

- `maxWorkers` 个普通槽；
- **额外 1 个保留槽**只给「人推进已有票据」的唤醒 —— 新活永远抢不走它；
- `urgent` 可以抢占一个 `low`（`interrupt` + 释放槽，session 保留）；
- 超 `budget.wallMs` / `maxTurns` / `deadline` → 降级成 `person/review`（有产出）或 `dropped`（没产出）。

## 状态是派生的

`stage` 不落库，由 `deriveStage(facts)` 现算，表驱动、自上而下第一个匹配行胜：

`person/answer → person/review → person/blocked|failed → working/queued → idle → working`

存 stage 就等于有两份真相，重启还能复活一份过期的。

每个 stage 都要能指出**谁把它推出去**。`person/review` 的出口是交付：worker 报了 `ready`，Super 把结果发给问的人，那一句结论落地时这张票就 `end`（`by: 'super'`）。票据的生死绑在「结果有没有送出去」上，而不是等人来按按钮——否则看板会一直说「有你要处理的事」，而实际上没有。

交付之前那半步由 Watchdog 补：票还 open 而最新报告是 `ready`，就是「有结果没人交付」。命中且 Super 空闲时往它 inbox 投一条 notice，点名是哪几张票。放在 sweep 里而不是 settle 回调里，换来两个性质——忙着的 Super 不会被打断，三张票同时完成也只叫一次。

## Watchdog

独立时钟（默认 5s），不在任何 agent turn 里跑 —— 能被它修的东西阻塞的回路不叫控制回路。

| 检查 | 动作 |
|---|---|
| 运行中但心跳停 | 记一条 note（不打断：忙着干活的工人不说话） |
| **运行中但会话日志不动** | 记一条 note，并把票标进情境上下文的【看起来卡住的】；动起来就撤掉 |
| 单个 worker turn 超墙钟 | 记 failed + 释放槽 |
| 超预算/截止 | 降级到 person/review 或 dropped |
| Super turn 超时 | `cancel({kind:'hook'}, {keepInbox:true})` |
| 票还 open 而结果是 `ready` | 往 Super inbox 投一条 notice，让它去交付 |

**心跳和会话日志是两个问题。** `heartbeatAt` 只在工人**回报**时动，而一个正在跑长命令的工人按定义不回报——从这里看，忙着的和死掉的完全一样。会话日志不哑：每次工具调用、每一步都落在里面。所以进展判定读的是 `ctx.sessionQuery.observeSession(workerSessionId).cursor`，两次巡检之间它不动超过 `workerStallTimeoutMs`（默认 180 秒）就算卡住。这条不用模型：判据是确定的、可测的，也不用为一个「要不要打断」的判断再花一次推理。

只提醒、不打断。长命令期间同样没有新事件，把它当成卡住去 interrupt，正是当初三分钟的研究任务在六十秒被砍两次的那个 bug。

## 上下文

一个会话承载所有群，所以：

- **每轮注入**（`systemPrompt.context`，函数形式，每请求重算）：在跑的票据摘要 + 阶段 + 最近一句回报，外加**卡在等人回答**的票据（来源是 `report.questioned` 这个结构化字段，不从散文里猜）；
- **等下属**用 `super110_wait`：阻塞到票据出结果或超时（默认 30 s，上限 600 s），受 `exec.signal` 约束，超时也返回最新状态而不是挂死。计划原本想复用 `job_output(wait)`，但瘦部署里没有 jobs 工具，只能自己拥有这个等待；
- **召回**用现成的 `dsh-tool-session-query`（`session_search` / `session_event_search` / `session_trace` / `session_event_trace` / `session_event_read`，背后是 `dsh-session-query-sqlite` 的 FTS5）；
- 长历史交给 `dsh-compaction-basic`，大块输出交给 `dsh-output-retention`；
- 不新建记忆系统：没有自建向量库，也没有自建压缩器。

## 投机执行（`@super110/speculative`，默认关）

四条基础特征里，「连续 / 高效 / 持久」说的都是**怎么答**，「主动」说的是**要不要答**。在这一包之前，后半句是个干脆的「不」：gate 把没 @ 的消息判 ambient 丢掉，之后没有任何东西再看过它一眼。

形状是事件驱动系统的老一套——便宜的筛子和贵的工人：

```
ambient 消息（gate 丢掉的那些）
  ↓ 按会话攒窗口（条数 + 时间窗，有界）
  ↓ dueReason：够条数，且其中一句长着问题的样子     ← 程序层，不花钱
  ↓ 冷却 + 每小时预算
  ↓ core.spawnDetached（同一个工人、同一个工作区，但没有票据、不占槽）
  ↓ worker 读整个窗口，判断有没有真问题
      ├─ 回「不值得说」 → 丢掉，记一行日志          ← 绝大多数
      └─ 回「值得说」+ 结论 → core.hold 递一条旁白给 Super
```

三个设计上的取舍：

- **不进票据板**。猜错的东西进了板子就像有人要的活，而且一个猜测占了槽会把真人排到后面。
- **准入门槛写在任务文本第一句**。「如果没有真问题就回不值得说」必须排在任务最前面——一个不知道自己被允许空手的工人，会挑窗口里最有意思的一句编出一份报告。
- **交付门槛留给 Super**。插件只把「值得说」的结论递过去，是不是真的值得打断人，由 Super 决定（它看得见完整上下文，也负责说话）。
- **什么时候递出去是部署的事**。`hold` 把结论交给 core，core 的 `proactiveDelivery` 决定：`immediate` 一有就说，`next-turn` 攒着等下一轮真人开口时一起说。同一句话丢进空房间是自说自话，跟着下一句递过去不额外花谁一分注意力；攒着的旁白有上限，免得沉默一周后把第一篇长文说给第一个路过的人。

默认关，因为它是这套里唯一会为没人要的请求花推理预算的包。

## 能力边界不是提示词

Super 与 worker 是**两套预设组装**，不是两段提示。两个预设都是 PTC 形态（工具从程序里调，见下节），差别只在「哪些工具存在」：

| | `super110-router`（Super） | `super110-worker` |
|---|---|---|
| shell | **没有** | bash / pwsh（按平台互斥） |
| 文件 | `tool-fs` **只读**（`write:false` `edit:false`） | `tool-fs` 全开 |
| 检索 | `tool-fs-search` / `tool-web` | 同左 |
| 召回 | `tool-session-query` | — |
| 呈现 | `md2img`、`generate_image` | `generate_image`（产出，不呈现） |
| 发信 | `super110_reply`（scoped） | `super110_report`（**全局注册**，唯一能跟上级说话的工具） |
| 编排 | `super110_dispatch/status/cancel/retry/wait/tell/peek` | — |
| 读平台 | `super110_history` / `super110_forward`（翻聊天记录、展开合并转发） | — |

**双向通道**：worker 用 `super110_report` 往票据上追加一行（`need_reply=true` 时记为 `blocked` 并用 `notify` 叫醒 Super）；Super 用 `super110_tell` 把话投进运行中 worker 的 inbox（`ctx.subagents.sendMessage`，下一个步骤边界生效）；`super110_peek` 读 worker 自己的会话日志（`ctx.sessionQuery.listEvents` + `readEvent`），把最近几条动作交给 Super 的模型去总结。三条都不新增配置。

**边界现在靠「装配里没有」而不是「运行期禁掉」**：router 预设根本没有 shell 插件，`tool-fs` 也关掉了写。这比 `tools.restrict` 硬，因为不需要模型配合、也不依赖工具名的字符串匹配。

`ctx.tools.restrict({ deny })` 仍然保留，但它只对**全局注册**的工具有效：preset 挂的工具是 agent 级的，restrict 的 deny 可以写尚未提供的名字，但它仍只管继承到的注册项。这也是启动诊断只报全局视图的原因——从 `setup` 里看，preset 的世界还没组装完。

## worker 走 PTC，router 不走

worker 在自己的预设 scope 里挂 `@deepseek-ai/dsh-tool-registry-ptc`：模型拿到的是**可编程的 SDK**，工具调用写在 `run_code` 程序里，而不是一次一个 round trip。worker 的活本来就是「读—搜—再读」的循环，一个程序代替二十次往返。router 不挂它：`run_code` 本身是任意代码执行，给了 router 就绕开「没有 shell、没有写文件」的装配边界；router 留在继承的 native root 上。

代价与前提写清楚：PTC 需要 `ctx.ptcRuntime`（stock base bundle 提供），**缺了会让整个启动失败**而不是半边生效；`maxParallelSubCalls` 默认 10；一个 scope 只允许一个 root registry。

## 持久化与恢复

两个域：`super110_ticket`（per-record）与 `super110_group`（global 覆盖）。票据的每次变更经 `TicketBoard` 的 mutation hook 排队落盘，写链串行；写失败只告警，因为内存里的板子仍是被执行的那份真相。`storageDomain` 不存在时退化为纯内存，启动时告警一次。

恢复不是「resume worker」：worker 是 subagent activation，活不过进程。启动时 `recover()` 读回 open 票据，用票据里保存的**原任务文本**重新派发（`Dispatcher.retry`），并记一条 progress 说明为什么重来。

## 面板

`@super110/panel` 是独立包，占 `/super110` 前缀：

| 路由 | 用途 |
|---|---|
| `GET /` | 自包含单页：票据（等人 / 进行中 / 已结束）、群策略、出站预览。无框架、无 CDN、无外链 |
| `GET /api/tickets` | 同一份数据的 JSON |
| `GET /api/groups` · `PUT /api/groups` | 监听名单与管理员限定群 |
| `POST /api/tickets/:id/cancel` · `/retry` | 人接管一张票 |
| `GET /api/events` | SSE，首帧立即、之后 2s 一次，**内容没变就不重发** |

写操作全部先校验再落地：非法 JSON 400、超大 body 413、未知字段 400、跨站 `Origin` 403。

**浏览器半包**在 `src/client/`，由 `tsdown` 打成 `lib/client.js`（CJS + `window.__ModuleLoader__.load({ id, factory })` 封装，React 与 `@deepseek-ai/dsh-client-*` 全部 external）。它注册两个插槽，同一个 id 串起来：

- `sidebar.panellist`：左侧栏的图标入口（`order: 30`）；
- `main`：点开后在主区域渲染的页面，数据直接同源 `fetch` / `EventSource` 打到上面那张 API 表——一份 API，两个视图，不是两份实现。

为什么需要单独的打包器：`tsc -b` 的产物是「一源一文件 ESM」，而 DSH 的 client-modules 每个包只服务**一个**打包后的文件。所以 `src/client` 被排除在 `tsconfig.json` 之外（否则 `tsc` 会在 `lib/client/` 旁边再吐一份 loader 读不了的 ESM），改由 `tsdown.config.ts` 编，类型检查单独跑 `tsc -p packages/panel/tsconfig.client.json`。
