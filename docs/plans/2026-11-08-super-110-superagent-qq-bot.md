# Super-110 实现计划（YAGNI 修订版）

> Super 取自 **Super Agent**（DeepSeek Harness 团队《Super-agent 设计探索：迈向更自主的 Agent 系统》）。
> 110 是机器人名字：十一个「灵」，简称**十一灵**。
> Super 是相对于 Sub 的：**不是「超级」，是「上级」**——它处于调度层，负责管理与派发 SubAgent。
>
> 计划日期：2026-11-08 · 目标仓库：`D:\Projects\Super-110`（当前为空目录）
> **修订说明（v2）**：v1 计划有大量与 DSH 现成能力重复的建设。本版先盘清 DSH 已有能力，再决定自建范围。包 8 → 4，领域概念 7 → 4。
>
> **修订说明（v3，2026-11-09）**：实现完成后按本文逐条核对，补上了 §5.1.8 的能力边界（`tools.restrict`）、§5.1.6 的启动恢复、§5.3 的独立面板包、§6 的持久化、§9 的契约套件与打断 e2e，并加了 `sendTargets` / `adminOnlyGroups` / `persona` 三个配置字段。
> **修订说明（v4，2026-11-09）**：删掉 v3 加的 `sendTargets`。它和 `allowGroups` 是两张平行表，一配就错配；而 `findThread` 只认「这个进程见过的会话」，所以它自己列出来的目标也解析不出来。真机表现：派活成功、17 秒收到工人报告、**一个字也发不出**、日志零报错。现在只有一张表（`Orchestrator.addressable()`），听和说同源。
> **两处与原文的偏差，都是实测推翻了假设**：
> 1. §5.1.4 说「不自建 wait 工具」，但瘦部署里**没有 `dsh-tool-jobs`**，于是加了 `super110_wait`（有界等待，受 `exec.signal` 约束）。
> 2. §5.1.7 的上下文接线：`dsh-spill-policy` 在 0.2.2-rc.1 里确实不存在（用 `dsh-compaction-basic` + `dsh-output-retention` 顶上）；`session-query-sqlite` 则**存在**，最初误判为缺失是因为 profile 没装包、且 patch 行写成了覆写而不是 `insert`。现已接通，Super 的工具面里有 `session_search` 等 5 个召回工具。
> 3. §5.3 的 client 半包（`sidebar.panellist`）已补：需要一台打包器，故为 `packages/panel` 单独加了 `tsdown`（客户端半包不吃 `tsc -b` 的一源一文件产出）。面板既有 `/super110` 单页，也有 GUI 侧边栏入口。
> 详见 [STATUS.md](../STATUS.md)。

---

## 0. 目标与成功标准

### 0.1 一句话目标

做一个 QQ 聊天机器人（十一灵），它的**收消息上下文完全不干活**：只判断要不要派活、只回复用户；所有长任务派给隔离的 SubAgent 后台执行，用户随时插话都能立刻得到回复。

### 0.2 成功标准（首版 DoD，已确认四项全要）

1. **仓库内 e2e**：in-repo OneBot mock 注入群消息 → Super 收到 → 回话 → 派活 → worker 产出 → 结果回原群。不依赖真机、不依赖真实 LLM key。
1b. **真机冒烟**（测试期）：连真实 OneBot（selfId `2690838570`／SnowLuma 1.14.22，`ws://127.0.0.1:3001`），**发信目标仅限**群 `747348481` 与私聊 `3509949348`。这是**测试期的发信边界，不是生产配置**。
2. **真实 LLM 端到端一次**：带 key 跑通；无 key 自动 skip。
3. **WebUI 面板**：真实 `dsh web` 里能看到票据 / worker 活动 / 待答问题。
4. **文档**：README + 架构说明 + 「新增 Source / 新增工具」cookbook。

### 0.3 明确不做

- **生产部署不在本计划范围**（测试期真机验证只碰上面两个目标）；GitHub / Feishu 不建包，只留契约 + cookbook。
- 不引向量库；不做 Mandate/Policy 版本化；不做 PR auto-merge 与 PR 跟随。
- **不做「过程卡片」（合并转发节点）**：长内容统一走 md2img 出图。
- 不修改 DSH checkout 任何文件（零源码 patch）。
- **不自建 DSH 已有的能力**（见 §3）。

---

## 1. SuperAgent 理念 → Super-110 的映射

已核对的读法：**super- = above/over，与 sub- 相对；SuperAgent 是 agent 的「管理系统」，不是「更强的 agent」。**

| 原文 | Super-110 落点 |
|---|---|
| 四特征之**连续** | 全部群 / 全部平台共用一个常驻 Session（不按群/平台分上下文） |
| 四特征之**高效** | 入站消息打断 Super 的 turn，worker 在后台照跑 |
| 四特征之**主动** | Source 事件总线（OneBot 首版）+ Watchdog |
| 四特征之**持久** | 票据落 `ctx.storageDomain`；重启恢复 open 票据 |
| 论断「单个 ReAct Loop 撑不住四点」 | Super 与 Worker 物理上两条命（两个 DSH Agent，各自 turn 驱动） |
| P1 注意力义务最小化 | 出站收口为「跟进 → （长文走图）→ 一句话结论」，**不做过程卡片**；等人类问题一律走 `ctx.userQuestions`（漏斗末端） |
| P2 默认无状态 | 票据状态落 store；不藏在内存或 Session 里 |
| P3 单一事实来源 | 票据域是权威；worker Session 是执行体，不是状态源 |
| P4 复用一切 | **本版的核心**：见 §3 |
| P5 所有变更皆有踪迹 | `domain/changed` + 票据 reports + Session 日志 |
| P6 先立边界后放权力 | worker 走独立 agent preset；Super 用 `restrict({deny})` 从能力边界禁掉重活工具 |
| 注意力浪费 | 漏斗模型落出站编排 + userQuestions + 面板 |
| 过度任务拆分 | `maxWorkers=3` + 保留 1 槽 + 同 Thread 票据复用 |

**已确认的三条核心行为：**①Super 只做收发/判断/回话/兜底；②入站消息打断 Super 但 worker 照跑，并提供工具继续等待；③全部群共享一个 Super 上下文，但给 SubAgent 补足平台/群/用户信息。

---

## 2. 宿主 seam 与 LLM 事实基础

### 2.1 三个硬约束（已核源码）

| 能力 | 确切机制 | 出处 |
|---|---|---|
| 常驻 root Agent | `ctx.agents.create(options): Promise<AgentHandle>`；`followup()` 可无限复用；存活期 = 创建它的插件 fiber | `core/agent/src/index.ts:393` |
| 会话进 WebUI | `workspaceRegistry.create()` → `workspace.attachSession()` | `experimental/webhook/src/session.ts:131-164` |
| Worker 启动 | `ctx.subagents.startActivation({provider:'spawn', request:{cwd, agentPreset, prompt, parent, signal}})` | `subagent/src/types.ts:31-183` |
| 打断 | `agent.cancel(cause,{keepInbox:true})` abort 当前 step signal；**工具的 `exec.signal` 就是这个 signal** | `agent-loop/src/agent.ts:175,551` |
| 后台活得比 turn 久 | `ctx.jobs` 只绑 owner 会话存活，与 `turn/end` 无关 | `jobs/src/index.ts:113` |
| 人格 | `setup(agentCtx)` 内注册 `systemPrompt.section('deployment:persona-prefix')` | `preset/persona/src/index.ts:62-75` |

1. **派活绝不把 `exec.signal` 传给 worker**（它是规范取消通道，会连坐）；worker 的 `AbortController` 由 core 自持。这是「被打断的活仍在后台跑」成立的前提。
2. **Super 的 handle 必须由长命插件持有**，否则 fiber 卸载会连 agent 一起拆。
3. **worker 权限不可上调**；要更高权限只能改 preset / 父会话配置。

### 2.2 LLM 路由

不自建 LLM 客户端（chat110 那种裸 `callLLM` 不移植），走 `@deepseek-ai/dsh-llm-pi-ai` 的手工声明网关路由：

```yaml
- name: '@deepseek-ai/dsh-llm-pi-ai'
  config:
    providers:
      super110-gateway:
        api: openai-completions
        baseURL: https://newapi.pko.svcfusion.com/v1
        apiKeyEnv: SUPER110_LLM_API_KEY      # 凭据 seam 引用名，配置与仓库绝不含密钥
        compat: { thinkingFormat: deepseek } # 处理网关的非标准 message.reasoning
        defaultContextWindow: 1000000
        defaultMaxTokens: 32768
        models:
          - id: GLM5.2N
            contextWindow: 1000000
            maxTokens: 32768
            reasoningEfforts: { off: none, low: low, high: high }
```

Super preset 用 `reasoningEffort: 'off'`（及时回复优先），Worker 用 `'high'`（质量优先）。二者同路由同模型，只差 reasoning 强度与工具集。

### 2.3 模型接入实测（2026-11-08，真实请求）

| 能力 | 实测 | 影响 |
|---|---|---|
| 流式 | delta 键 `role/reasoning/content`；usage 在 `choices: []` 末尾 chunk | 必须开 `stream_options.include_usage`；累加器要容忍空 choices 带 usage |
| function calling | `finish_reason: 'tool_calls'`，arguments 标准 JSON | 可用，无需伪 XML 兜底 |
| json_schema | `strict:true` 被遵守，返回合法 JSON + `stop` | worker 的 `outputSchema` 报告可直接用 |
| 图片输入 | 合法 PNG 正确识别；**坏 PNG → 500 `multimodal preprocessing error`** | 附件解码失败是 500 不是 400，要单独识别为「附件无效」而非模型故障 |
| reasoning 关闭 | `reasoning_effort:'none'` → `reasoning_tokens: 0`；`enable_thinking:false` 与 `thinking:{type:'disabled'}` 均无效 | 只有 `reasoning_effort` 有效 |
| 预算陷阱 | `max_tokens:512` → reasoning 吃光 → `content:null` + `finish_reason:'length'` | **空回复但不是错误**，必须专门处理 |
| 缓存 | `usage.prompt_tokens_details.cached_tokens` 有值 | 直接读，不做前缀复用估算 |
| 模型名 | 回显为网关别名 `/models/deepseek_v4_1_flash` | 不能靠 model 名判断能力 |

---

## 3. 复用边界：DSH 已有什么 vs 我们要建什么

> 这是 v2 最重要的修订。v1 计划里的 bash / web-search / browser 工具包、会话检索索引、注意力问题、后台等待、压缩、spill —— **全部是 DSH 现成的**。

### 3.1 直接复用，不重造

| 需求 | DSH 现成能力 | 相关包 |
|---|---|---|
| bash / pwsh / 终端 | `bash` / `pwsh` / 持久终端 + 沙箱 | `dsh-tool-bash` `dsh-tool-pwsh` `dsh-tool-bash-persistent` `dsh-tool-terminal` `dsh-bash-sandbox` |
| 文件读写改搜 | fs 工具集 | `dsh-tool-fs` `dsh-tool-fs-search` `dsh-tool-str-replace-editor` |
| 联网搜索 / 抓页 | `web_search` / `web_fetch` + 提供方 | `dsh-tool-web` `dsh-web-search-exa` `dsh-web-fetch-http` |
| 浏览器自动化 | browser-use provider 注册表 | `dsh-browser-use` |
| 后台长任务 + 等待 + 完成唤醒 | jobs 注册表 + `job_output/job_list/job_kill` | `dsh-tool-jobs` |
| 子代理委派与控制 | `ctx.subagents` + 工具 | `dsh-tool-subagent` `dsh-tool-subagent-control` |
| **结构化地问人** | `ctx.userQuestions.ask()` / `askTimed()`（问完可让 agent 继续独立干活） | `dsh-user-questions` `dsh-tool-ask-user` `dsh-client-ui-user-questions` |
| **会话全文检索** | `ctx.sessionQuery` + SQLite FTS5 带排序搜索 | `dsh-session-query` `dsh-session-query-sqlite` `dsh-tool-session-query` |
| 大输出落盘 | `ctx.spillStore` + 超阈值自动替换首尾并给地址 | `dsh-spill` `dsh-spill-local` `dsh-spill-policy` |
| 上下文压缩 | compaction 引擎 + 图片离载 + 工具结果剪枝 | `dsh-compaction` `dsh-compaction-basic` `dsh-compaction-image-offload` `dsh-compaction-tool-result-pruner` |
| 持久目标 + 自动续轮 | goal + round driver | `dsh-goal` `dsh-goal-round-driver` `dsh-tool-goal` |
| 定时 / cron | schedule（宿主重启保留） | `dsh-schedule` `dsh-tool-schedule` |
| 并行扇出编排 | workflow 脚本 `agent()/parallel()/pipeline()` | `dsh-workflow` `dsh-tool-workflow` |
| todo / 计划 | todo、plan | `dsh-tool-todo` `dsh-plan` |
| 工具超时 / 重复提醒 | 超时策略、重复工具提醒 | `dsh-tool-call-timeout-policy` `dsh-repeat-tool-reminder` |
| 工具结果 UI 卡片 | tool presentation | `dsh-agent-tool-presentation` `dsh-tool-present` |
| 面板 | jobs / subagent / goal / schedule / user-questions 面板 | `dsh-client-ui-jobs` `-subagent` `-goal` `-schedule` `-user-questions` |
| LLM 路由 / 重试 / 凭据 | pi-ai / retry / credentials | `dsh-llm-pi-ai` `dsh-llm-retry` `dsh-credentials` |
| **图片生成** | `generate_image`（gpt-image / nano-banana / gemini 家族；三种渠道 `images` / `genai` / `chat`；站点模型目录 + group 路由 + 参考图） | `dsh-neartoken` |
| WebUI 本体 | web app + webserver | `dsh-web-app` `dsh-host-webserver` |

**因此 v1 计划中的这些包被删除**：`tool-bash`、`tool-web-search`、`tool-browser-use`（DSH 已有）；自建「召回索引域」与「记忆压缩」也被删除（改用 `session-query-sqlite` 与 `compaction`）。

**保留自建的**：`tool-md2img`（markdown→图片，DSH 与 neartoken 都没有等价能力）、`tool-image-gen`（要 `/v1/images/edits` 真编辑，neartoken 只到 `generations`）与 IM 出站链路——见 §5.4。

### 3.2 为什么不用 `ctx.agentTeams` 做 worker 底座（诚实取舍）

`ctx.agentTeams` 已经提供了任务板（`createTask/updateTask`，revision CAS + blockedBy DAG + owner + writeScopes）、`waitForChange`（signal 只取消等待）、`interrupt`（不清 inbox）、roster 与 Web 投影——**语义上几乎就是本项目的 Ticket/Assignment/等待/面板**。

不用它的原因是它**唯一但致命的缺口**：`SpawnTeammateRequest` 只有 `name/description/prompt/context/provider/signal`，**没有 `cwd`，也没有 `agentPreset`**（`experimental/agent-team/src/types.ts:165`）。而本项目 P6 的核心是「Super 与 Worker 用不同 agent preset，从能力边界保证 Super 不干活」——teammate 只能继承 Lead 的组装，会导致 worker 的工具集不比 Super 多，方向正好相反。

**处置**：worker 走 `ctx.subagents.startActivation`（支持 `cwd` / `agentPreset` / `outputSchema`）；票据板迁到自己的 storage 域，但**字段与状态机照抄 `TeamTask` 的语义**（CAS `revision`、`blockedBy`、`ownerId`、`status` 的 pending/in_progress/completed/deleted）。不混用两者，避免 roster 与票据板两套真相。

### 3.3 Super-110 真正要自建的 8 件事

1. **IM Source 层**：OneBot v11 适配（归一化、@/引用判定、群策略、出站、mock server）——DSH 没有 IM 渠道。
2. **「全部群共享一个 Super Session」+ 上下文标签注入**：`[平台/群id/群名] 昵称(uid): 文本` ——DSH 无此概念。
3. **打断决策**：新消息何时 `cancel`、何时 `steer`、何时扇出到既有 worker。
4. **出站编排（注意力漏斗）**：跟进 → 一句话结论；长内容用 **md2img 渲染成一张图**代替过程卡片；**发送类工具只授予 Super**，worker 无任何出站能力。
5. **worker 任务封装**：SubAgent 的 task prompt 必须自包含群名/发送者/时间/goal。
6. **Watchdog**：心跳超时、worker 卡死、job 逾期、启动恢复——DSH 没有通用的卡死检测回路。
7. **priority 调度与保留槽**：DSH 明确无并发上限、也不会自动释放 owner。
8. **IM 唤醒策略与授权名单**：`allowGroups` / `adminOnly` / `owners` ——permission presets 是 agent 权限，不是 IM 唤醒策略。

### 3.4 仓库结构（4 包）

```
Super-110/
├─ pnpm-workspace.yaml · package.json · tsconfig.base.json · vitest.config.ts · AGENTS.md · README.md
├─ scripts/dev-link.ps1            # 一次把所有包 dsh plugin add link: 到指定 profile
├─ docs/{architecture.md, cookbook-add-source.md, cookbook-add-tool.md, deploy.md}
└─ packages/
   ├─ core/              # @super110/core        编排层（§3.3 的 1-8 中的 2/3/4/5/6/7/8）
   ├─ source-onebot/     # @super110/source-onebot  OneBot v11 + mock server
   ├─ panel/             # @super110/panel       IM 特有面板（票据 / 群策略 / 出站预览）
   └─ tool-md2img/       # @super110/tool-md2img  markdown→图片（含 mermaid/katex），**仅 Super 可用**
```

每个包仍是**独立 bundle**（各自 `cordis.patch.yml` + `dsh.bundle.patch`，逐个 `dsh plugin add`），骨架照搬 `dsh-plugin-komari`：`type:module` + `exports` + `files:["lib/","cordis.patch.yml"]` + `peerDependencies(@deepseek-ai/*)` + `peerDependenciesMeta.optional` + `tsdown` 双产物（panel 才有 client 半包）+ `tests/`；不导出 default。

---

## 4. 领域模型（4 个概念）

```ts
interface Trigger {            // 归一化入站事件（Source 的唯一出口）
  id: string                   // 幂等键：同一 trigger 接受两次只产生一张票据
  source: string               // 'onebot'
  instance: string
  receivedAt: number
  thread: ThreadRef
  sender: { id: string, name: string, roles?: string[] }
  text: string                 // 元素已展开（图片/文件→占位符）
  attachments: AttachmentRef[]
  addressed: boolean           // @ 了机器人或引用其消息
  origin: 'person' | 'bot'     // 'bot' 一律丢弃，防自激
}

interface ThreadRef { channel: string, channelId: string, channelName?: string }

interface Ticket {              // 只存 IM 扩展；DSH 侧执行体是 subagent activation + job
  id: string                    // = TeamTask 风格的 'tk-<n>'
  revision: number              // CAS
  goal: string                  // SMART 终态
  status: 'open' | 'ended'
  priority: 'urgent' | 'normal' | 'low'
  budget: { maxTurns: number, wallMs: number }
  deadline?: number
  threads: { key: string, thread: ThreadRef, contextOnly?: true }[]   // 订阅的会话
  originTriggerId: string
  workerSessionId?: string      // 冷恢复
  assignment?: { status: 'queued'|'running'|'suspended'|'ended', startedAt?: number, endedAt?: number, slot: boolean }
  reports: Report[]
  plan?: string
  heartbeatAt: number
  createdAt: number, updatedAt: number
  ended?: { at: number, by: 'person'|'worker'|'watchdog', reason: string }
}

interface Report {
  kind: 'progress' | 'ready' | 'blocked' | 'failed' | 'dropped'
  text: string; at: number
  questioned?: boolean          // 已通过 ctx.userQuestions 提问（结构化字段，不从文本推断）
}

type Stage = 'person/answer' | 'person/review' | 'person/blocked' | 'person/failed'
           | 'working/queued' | 'idle' | 'working'
```

**相对 v1 砍掉的**：`Attention` → 用 `ctx.userQuestions`（问题即工具调用，天然持久、天然进面板）；`Assignment` 独立实体 → 降级为 Ticket 上的内联字段；`Subscription` → 降级为 `Ticket.threads[]`；`disposition` 表 → 用 Session 日志 + `Repor`t 已经足够审计。

`stage` 判定（自上而下第一个匹配行胜）：`person/answer`（有未答的 userQuestions 调用）→ `person/review`（最新 ready）→ `person/blocked|failed` → `working/queued` → `idle` → `working`。

---

## 5. 子系统设计

### 5.1 `@super110/core`

#### 5.1.1 服务契约

```ts
interface Super110 {
  registerSource(factory: SourceFactory): () => void
  registerTool(tool: Super110Tool, callerCtx?: Context): () => void
  listTickets(filter?: TicketFilter): TicketView[]
  getTicket(id: string): TicketView | undefined
  cancelTicket(id: string, reason: string): Promise<void>
  retryTicket(id: string): Promise<void>
  ingest(trigger: Trigger): Promise<'ignored' | 'queued' | 'subscribed' | 'dispatched'>
}
interface SourceHost {
  ingest(t: Omit<Trigger,'id'|'source'|'instance'|'receivedAt'>): Promise<void>
  deliver(thread: ThreadRef, msg: OutboundMessage): Promise<DeliverReceipt>
  log(level: 'info'|'warn'|'error', message: string, detail?: unknown): void
}
```

#### 5.1.2 入站主路径

1. **Fast Path（纯代码，不过模型）**：`origin==='bot'` 丢弃 → 平台/群白名单 → 管理员限定群 → `addressed===false` 且该 Thread 无 open 票据 → 只进最近消息环，不唤醒。
2. **票据扇出**：该 Thread 有 open 票据 → 作为 Input 投给对应 worker（不过 gate），同时给 Super 一条 notice。
3. **唤醒 Super**：`status==='running'` → `cancel({kind:'user'},{keepInbox:true})` 后 `followup`；否则直接 `followup`。消息体带结构化上下文：
   `<msg source="onebot" channel="group" channel_id="123456" channel_name="某某群" sender="某甲" sender_id="10001" addressed="true" time="…">文本</msg>`
   身份规则：昵称人人可改，**身份只认 uid**。
4. 幂等：`Trigger.id` 已存在则返回 `'ignored'`。

#### 5.1.3 派发与等待

```ts
// super110_dispatch：立即返回，绝不阻塞 turn
const abort = new AbortController()             // ★ core 自持，不连 exec.signal
const act = await ctx.subagents.startActivation({
  provider: 'spawn', label: ticket.goal.slice(0, 60),
  childId: brandString<SessionId>('worker-' + ticket.id),
  request: { cwd: workDir(ticket), agentPreset: 'super110-worker',
             prompt: [taskBlock(ticket)], parent: superAgent,
             signal: abort.signal, outputSchema: REPORT_SCHEMA },
  signal: abort.signal, delivery: 'caller',
})
```

- worker 用 `spawn`（唯一支持独立 `agentPreset` 的 provider）；`outputSchema` 让其终局报告可结构化（实测 json_schema 可用）。
- 后续 Input 走 `ctx.subagents.sendMessage`（running 则 steering 在下一步消费 / idle 唤醒 / 不在线冷恢复）。
- 终局：`stopReason==='completed'` 且有 `structured` → `ready`；否则映射 `failed` / `dropped`。
- **不用自建 `wait` 工具**：worker 完成通知由 `delivery:'parent'` 或 `ctx.jobs` 的完成唤醒送达；需要主动查则用现成的 `job_output`（`dsh-tool-jobs`）语义。

#### 5.1.4 面向模型的工具（全部带 `super110_` 前缀）

| 工具 | 行为 |
|---|---|
| `super110_dispatch({goal, context?, priority?, deadline?})` | 建票据 + 起 worker，立即返回 `{ticket_id, stage, slot}` |
| `super110_status({ticket_id?})` | 票据视图（stage / 最新 report / 心跳 / worker 活动） |
| `super110_cancel({ticket_id, reason})` | abort core 的 AbortController → `activation.dispose()` → 票据 `ended{by:'person'}` |
| `super110_reply({text?, attachments?, thread?})` | **出站唯一出口**：文本 / 图片 / 文件都从这一个口出；`attachments` 收 md2img 或 image-gen 产出的本地路径 |

**等待**：不新建 wait 工具——worker 完成后由通知唤醒 Super；需要阻塞式收集时复用 `dsh-tool-jobs` 的 `job_output(wait)`（其 signal 语义同样是「只取消等待」）。
**问人**：不新建 `attention` 工具——直接用 `dsh-tool-ask-user`（`ctx.userQuestions`）。
**召回**：不新建 recall 工具——直接用 `dsh-tool-session-query` + `session-query-sqlite` 的 FTS5。

Super 自己的正文不自动发（chat110 的教训），一切出站走 `super110_reply`；阈值常量集中在 `constants.ts`。

**出站权限边界（已确认）**：发送类工具**只有 Super 有**。worker 侧不放任何发送/呈现工具，它只产出内容（文本 / markdown / 图片路径），由 Super 决定怎么说、要不要渲染成图、发到哪个群。这正是注意力漏斗的落点——只有 Super 面对人。

**不做过程卡片**：chat110 的 `send_process` → 合并转发节点那套不移植。长内容一律 `md2img` 渲染成一张图后由 `super110_reply` 带 `attachments` 发出。

#### 5.1.5 priority 调度（已确认方案）

`maxWorkers=3` + **1 个保留槽**只给人推进已有票据的唤醒。槽满：`queued` 按 priority 降序 + FIFO；`urgent` 可挂起一个 `low`（`ctx.subagents.interrupt` + 置 `suspended`，**不 dispose session**），槽空后按优先级恢复。超 budget/deadline → 降级 `person/review` 或 `dropped` 并入待答队列。

#### 5.1.6 Watchdog

`ctx.setInterval` 5s 巡检（注册在 core fiber 上）：心跳超时 60s / worker turn 墙钟 10min / 后台 job 逾期 30min（`ctx.jobs.kill`）/ Super 卡死 15min（`cancel({kind:'hook'})`，保留 inbox）/ store 写失败告警。
**启动恢复**：扫 open 票据 → 有 `workerSessionId` 且 session 存在则 `ctx.agents.resume` 并投 recovery note；否则重建 Assignment。

#### 5.1.7 上下文共享与 Inline&Spill

- **Inline**：`agent/pre-step` 里 `ctx.systemPrompt.context()` 注入「open 票据摘要 + 最近 N 条会话消息 + 待答问题」，不写历史。
- **Spill / 压缩**：**全用现成的**——`dsh-spill-policy`（超 `maxInlineTokens` 自动替换首尾 + 给地址）与 `dsh-compaction-basic`（会话自动压缩）。本项目不自建压缩器、不自建记忆域。
- **跨票据沉淀**：用 `ctx.sessionQuery`（FTS5）检索历史，用 `dsh-goal` 承载超长目标，不新建记忆系统。

#### 5.1.8 preset 与人格

- `super110-router`（Super）：`super110_*` + `@super110/tool-md2img` + 少量只读工具（read / session-query）；`ctx.tools.restrict({deny})` 掉 bash / 写文件 / 浏览器 —— 能力边界而非 prompt 保证「不干活」；shell 命令 5s 转后台。
- `super110-worker`：`dsh-tool-bash` / `dsh-tool-web` / `dsh-browser-use` / `dsh-tool-fs` / `dsh-tool-jobs` / `dsh-tool-session-query` / `@super110/tool-image-gen`；`approval:'never'`（委派边界强制）；60s 转后台。**没有任何发送类工具**（`super110_reply` 与 md2img 都不在 worker 的组装里）。
- **人设直接沿用** chat110 的十一灵（傲娇小恶魔系猫娘）：`systemPrompt.section('deployment:persona-prefix')` 注入原文照抄。**人格气质 ≠ 职责边界**——她是傲娇猫娘，同时也是上级调度者，两者不冲突。
- **但 `SEND_RULES` 必须重写，不能照抄**：chat110 那份规则讲的是 `send_progress` / `send_process` / `send_conclusion` 三件套，本项目只剩「跟进 → 一句话结论」两件套且多了 md2img 走图规则，照抄会指使模型调用不存在的工具。`IDENTITY_RULE`（昵称人人可改、身份只认 uid）可原样沿用。段顺序保持 人设 → SEND_RULES → IDENTITY_RULE 以保 KV 前缀复用。

### 5.2 `@super110/source-onebot`

OneBot v11 正/反向 WS + `Authorization: Bearer`；事件归一化；CQ 码展开为纯文本 + 占位符；`addressed` 判定（CQ `at` 命中 `self_id` 或引用自身消息，支持一条消息多个 @）；`origin` 判定（`user_id===self_id` → `'bot'` 丢弃）；出站 `send_group_msg` / `send_private_msg`（合并转发节点、图片/文件）；群策略 `allowGroups` / `adminOnlyGroups`（配置种子 + store 覆盖）。
**mock server**：`testing/mock-onebot.ts` 提供 `injectGroupMessage()` / `injectPrivateMessage()` / `expectAction()` / `waitForAction()`。

### 5.3 `@super110/panel`

只做**IM 特有**的三块：票据看板（stage 徽标 + 心跳 + worker 最近动作）、群策略编辑、出站预览。roster / jobs / 待答问题 / goal / schedule 直接复用 DSH 现成面板，不重画。
client 半包挂 `sidebar.panellist`；数据走 `ctx.webServer.register({kind:'prefix', path:'/super110'})` 的 REST+SSE。

### 5.4 `@super110/tool-md2img` 与 `@super110/tool-image-gen`

| 包 | 工具 | 注册到 | 说明 |
|---|---|---|---|
| `tool-md2img` | `md2img({markdown}) → {path}` | **仅 router（Super）** | markdown → 图片（内联 marked / katex / mermaid，免网络）；**替代过程卡片**，是唯一的长内容出站形态；返回路径供 `super110_reply` 的 `attachments` 使用 |
| `tool-image-gen` | `generate_image({prompt, images?, size?, quality?, input_fidelity?}) → {path}` | router + worker | 图片**生产**；**默认走真编辑**（`/v1/images/edits` multipart），保留原图细节 |

**md2img 只在 Super**：过程卡片砍掉后它是长内容的唯一出站形态，属于**呈现**；worker 只产出内容，不做呈现。
**image-gen 两边都要**：画图 / 改图是任务产出、不是出站；worker 画完把路径写进报告，由 Super 决定发不发。

`im_send_image` / `im_send_file` / 合并转发卡片都不做：前两者已由 `super110_reply` 的 `attachments` 覆盖，后者被明确砍掉。

#### 5.4.1 图片生成：照 chat110 的 `edits` 优先两档（已确认要真编辑）

**不用 `dsh-neartoken` 的 `generate_image`**：它只定义了 `GENERATIONS_PATH = '/v1/images/generations'`（`src/host/images.ts:38`），**没有 `/v1/images/edits`**，等价于 chat110 的 `reference` 备选档——参考图生图、原图细节不保留。已确认要真编辑，故自建，直接移植 `chat110-gpt-image-generation` 的已验证实现。

**请求形态（`apiBase()` 会剥尾部 `/` 与 `/v1`，endpoint 可带可不带）**：

| 场景 | 请求 |
|---|---|
| 无参考图 | `POST {base}/v1/images/generations`，JSON `{model, prompt, n:1, size?, quality?}` |
| 有参考图，`editMode:'edits'`（**默认**） | `POST {base}/v1/images/edits`，**multipart/form-data**（model / prompt / image / size / quality）→ 真编辑，保留原图细节 |
| 有参考图，`editMode:'reference'` | 退回 generations + image 数组 |

响应取 `data[0].b64_json` 或 `data[0].url`（含 data URL），落盘成文件后返回路径。`401/403` 不重试并明确报「鉴权失败，检查 apiKey」；5xx / 网络错误按 `retry` 重试。单次生成 25~60 秒，故 `timeout` 600000（工具总预算）、`requestTimeout` 240000。

**配置面**（照抄 chat110 并保留其默认值）：`endpoint` / `apiKey`（secret）/ `model` / `timeout` / `requestTimeout` / `retry` / `maxRefImages`(3) / `maxRefBytes`(8MiB) / `defaultSize`('') / `defaultQuality`('') / `editMode`(`'edits'`)。

**参考图来源**：`images` 支持本机绝对路径 / http(s) / data URL / `"session"`（取当前 trigger 的附件）。`"session"` 只在 Super 侧有意义（worker 没有 trigger 上下文），worker 只用显式路径——Super 把附件路径随 task 传下去。

**附件流转**：QQ 图由 `source-onebot` 落盘 → 路径随 task 给 worker → worker 调 `generate_image({images:[path]})` → 路径进报告 → Super 用 `super110_reply({attachments:[path]})` 发出。

**凭据**：图片 key 与 LLM key **是两把不同的**（现网 chat110 用的图片 endpoint 是 `llm.pko.svcfusion.com`、model `gpt-image-2.5-flare`）。配置面里分成两个凭据引用，互不复用。

---

## 6. 数据与持久化（2 个域）

| 域 | 布局 | 表 | 内容 |
|---|---|---|---|
| `super110_ticket` | `per-record` | `ticket` | Ticket 全字段（`revision` 做 CAS） |
| `super110_group` | `single` | `global` | 群策略运行时覆盖 |

其余一概不建：召回靠 `ctx.sessionQuery`，spill 靠 `ctx.spillStore`，压缩靠 `ctx.compaction`，待答问题靠 `ctx.userQuestions`。

---

## 7. 失败模式

| 场景 | 期望 |
|---|---|
| 用户消息在 Super toolcall 中到达 | turn 被 cancel，立刻回复；worker 不受影响 |
| 用户消息在 worker 执行中到达 | 作为 Input/steering 投给 worker + 给 Super notice |
| worker 非 `completed` | 票据 `person/failed`，diagnostic 入待答队列；**不得**当成功回复用户 |
| `finish_reason==='length'` 且 `content===null` | 判「thinking 吃光预算」：加倍 `max_tokens` 重试一次，仍空记 `empty_reply` 并发兜底文案 |
| 图片输入 500 `multimodal preprocessing error` | 附件无效而非模型故障：降级为 `[图片无法解析]` 占位继续 |
| 槽满且全是 `low` | `normal` 排队不抢占；`urgent` 挂起一个 `low` |
| 进程重启 | open 票据恢复；在飞 worker 收 recovery note |
| 无 LLM key | 真实 e2e 自动 skip，CI 保持绿 |
| 同一 trigger 重复 ingest | `Trigger.id` 幂等，返回 `'ignored'` |
| 机器人自身消息回流 | `origin==='bot'` 丢弃 |
| Super 一轮没调出站工具 | 服务层兜底：正文按「一句话结论」规则裁剪后发出 |

---

## 8. 实施阶段

| Phase | 内容 | 依赖 | 写范围 |
|---|---|---|---|
| **0 骨架** | workspace / tsconfig / vitest / 根脚本 / `packages/core` 空插件 + patch + tsdown / `dev-link.ps1` | — | 根 + `packages/core` |
| **0.5 LLM 路由预检** | 挂 `super110-gateway`，真实 key 跑通流式+usage、function calling、json_schema，并验证 `off` / `high` 的 reasoning token 差异 | 0 | profile patch only |
| **1 票据域 + 模型** | 4 概念 zod schema、`super110_ticket` 域、`stage` 派生纯函数 | 0 | `packages/core/src/ticket/**` |
| **2 Super Session** | `agents.create` + workspace + attachSession + permissionPresets；人格 / SEND_RULES / IDENTITY_RULE / `restrict({deny})`；`super110_reply` 出站编排 | 1 | `packages/core/src/{agent,prompt,outbound}/**` |
| **3 Source 契约 + OneBot** | `registerSource` / `SourceHost` / OneBot WS 正反向 + 归一化 + 群策略 + mock server；**末尾做真机冒烟**（只发 `747348481` 群与 `3509949348` 私聊，先跑 `get_login_info` / `get_group_info` 只读项再发一条） | 1 | `packages/source-onebot/**` |
| **4 dispatch / cancel / worker** | `startActivation` + 自持 AbortController + `delivery:'caller'` + `outputSchema` + `super110_dispatch/status/cancel` | 2,3 | `packages/core/src/dispatch/**` |
| **5 调度 + Watchdog** | slot 池 + 保留槽 + priority + suspend/resume + budget 降级 + Watchdog + 启动恢复 | 4 | `packages/core/src/schedule/**`、`watchdog/**BT@@ |
| **6 上下文与 panel** | `agent/pre-step` 动态注入；接 `dsh-spill-policy` / `compaction-basic` / `session-query-sqlite`；panel 三块 | 2,4 | `packages/core/src/context/**`、`packages/panel/**BT@@ |
| **7 md2img** | `md2img` 单包（仅 router）+ 契约测试（含「md2img 在 worker 不可见」的负向断言）；`generate_image` 由 `dsh-neartoken` 提供，本阶段只做接线验证 | 2 | `packages/tool-md2img/**` |
| **8 文档与验收** | README / architecture / 两篇 cookbook / deploy；DoD 四项；真实 LLM 覆盖 `off` 与 `high` 两条路径 | 全部 | `docs/**` |

并行安全：2 / 3 / 7 互不重叠可并行；4 依赖 2+3；5 依赖 4；6 依赖 2+4。

---

## 9. 测试策略

| 层 | 内容 |
|---|---|
| Unit | `stage` 派生全分支、slot/priority/抢占、budget 降级、CQ 展开、`addressed` 判定 |
| 契约 | 每个 Source 过 `SourceFactory` 套件；每个工具过 `Super110Tool` 套件 |
| 集成 e2e | mock OneBot → Super → dispatch → worker（假 LLM）→ 结果回群 |
| **打断 e2e** | worker 跑 5s 的活，中途 cancel Super 的 turn，断言 worker 仍完成且结果送达 |
| 真实 API e2e | 带 key 跑一次；无 key `describe.skip` |
| 组合 preflight | `dsh plugin add link:` + `dsh --profile` 加载全部包不报错 |

只 mock LLM / 网络 / 时钟；断言「世界」而不是「自报」。

---

## 10. 配置面（Schemastery）

| 字段 | 默认 | 说明 |
|---|---|---|
| `stateDir` | `<DSH_HOME>/super110` | worker 目录 |
| `maxWorkers` | `3` | slot 数（另有 +1 保留槽） |
| `heartbeatTimeoutMs` / `workerTurnTimeoutMs` / `backgroundJobLimitMs` / `superTurnTimeoutMs` | `60000` / `600000` / `1800000` / `900000` | Watchdog 阈值 |
| `maxToolRounds` | `20` | Super 单轮工具上限 |
| `longDocMinChars` | `200` | 正文超此长度**强制**走 md2img 出图，不许纯文本硬灌（替代已砍的过程卡片） |
| `md2imgMaxMarkdownChars` | `8000` | 单次 md2img 的 markdown 上限，超了要求模型分节 |
| `replyMaxChars` | `60` | 一句话结论的字数上限 |
| `persona` | 十一灵默认人设 | 可覆盖 |
| `owners` | `[]` | 主人 uid |
| `llmProvider` | `'super110-gateway'` | pi-ai 路由名 |
| `superReasoningEffort` / `workerReasoningEffort` | `'off'` / `'high'` | 两条命的不同强度 |
| `maxOutputTokens` | `32768` | 必须给足，否则 reasoning 吃光预算 |
| 凭据（LLM） | `SUPER110_LLM_API_KEY` | 经 DSH 凭据 seam 解析，仓库内无密钥 |
| 凭据（图片） | `SUPER110_IMAGE_API_KEY` | 与 LLM key **是两把**，互不复用；同样走凭据 seam |
| 图片生成 | 走 `dsh-neartoken` 自己的配置 | `baseURL` 指向你的 New API 部署 + 在 Settings → 图片生成里启用模型；Super-110 不自建 |
| `allowGroups` / `allowPrivate` | `[]`（空 = 不监听任何） | **监听**白名单；通用配置项。测试期取值：群 `747348481`、私聊 `3509949348` |
| `sendTargets` | 空 = 只允许回 `allowGroups`/`allowPrivate` 内 | **发信**边界，代码级硬校验；越界抛错且不重试。测试期天然锁死在那两个目标，生产按需放开 |
| `adminOnlyGroups` / `owners` | `[]` / `[]` | 管理员限定群、主人 uid（测试期 owner 为 `3509949348`） |
| Source 实例配置 | — | OneBot 的 endpoint / token / selfId |

---

## 11. 假设

1. **测试期与 chat110 共用同一 OneBot 账号**（selfId `2690838570`／谷谷布／SnowLuma 1.14.22），已实测可同时接入；`747348481` 与 `3509949348` 是**测试发信边界**，生产用通用 `allowGroups`/`allowPrivate` 配置。生产是否换独立账号不在本计划范围。
2. DSH 运行时以本机 `0.2.2-rc.1` 为准；cordis `~4.1.0`。
3. 「共享上下文」= 一个 DSH Session 承载全部群消息；Super 与 Worker 都是 DSH Agent。
4. `@deepseek-ai/dsh-experimental-agent-team` 只借语义不借实现（原因见 §3.2）。
5. 首版不接 GitHub / Feishu，但 `SourceFactory` 契约 + cookbook 保证是「加一个包」。
6. 图片生成用 `dsh-neartoken` 的 `generate_image`；接受它只有 `generations`（无 `/v1/images/edits` multipart 真编辑）这一限制，必要时再补自建包。

---

## 12. 风险

| 风险 | 缓解 |
|---|---|
| 单 Session 上下文随群消息量爆炸 | 依赖 `spill-policy` + `compaction-basic`（Phase 6 与 Phase 2 同优先） |
| 误把 `exec.signal` 传给 worker 会连坐取消 | Phase 4 打断专项 e2e；代码 review 红线 |
| DSH 包名/配置面随版本漂移 | 依赖一律 `peerDependencies` + `optional`；Phase 0.5 先做真实组合预检 |
| agentPreset 差异导致 worker 工具不足 | Phase 4 加「worker preset 下工具可见 / router 下被 deny」的契约测试 |
| `link:` 多包 workspace 依赖解析 | `dev-link.ps1` 一次链全部；包间只用 peer `@super110/core` |
| client 半包只挂裸包名行 | panel 根行 `name` 必须等于包名 |
| **与 chat110 抢同一账号**：selfId `2690838570` 是 chat110 正在用的号，且 chat110 未配 `allowGroups`（监听全部群与私聊）。测试群 `747348481` 里两个 bot 会各回一次。 | 测试前置：临时停 chat110，或在 koishi.yml 给 chat110 加 `allowGroups` 排除该群；Super-110 侧用 `allowGroups`/`allowPrivate` 收紧监听。**需你授权改 koishi 配置。** |
| `editMode:'edits'` 依赖服务端支持 multipart `/v1/images/edits` | 现网 `llm.pko.svcfusion.com` + `gpt-image-2.5-flare` 已跑通（chat110 在用）；新端点先跑一次 `edits` 冒烟，失败自动降 `reference` 并告警 |
