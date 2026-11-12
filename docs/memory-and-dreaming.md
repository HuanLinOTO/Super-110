# 记忆与做梦

Super-110 的长期记忆方案。终版，无演进说明。依据见 [§9](#9-依据)，调研原文在 [docs/research/](research/)，产物样例在 [docs/samples/dreaming/](samples/dreaming/)。

前提：110 是**一个常驻会话管全部平台**。任何一条记忆默认对所有群生效——本方案多数防护措施都源于这一点。

## 1. 一句话

**L0 原始记录永不改；做梦在离线批量里把 L0 提炼成带触发条件的指令；召回只按指针取，正文不进上下文。**

## 2. 四层

分层依据只有一条：进不进模型上下文。

| 层 | 内容 | 进上下文 | 写者 | 可改 |
|---|---|---|---|---|
| **L0 原始记录** | session 事件、票据与报告、`inbox/` 行 | 否，仅做梦与排查读 | 系统 | **仅追加** |
| **L1 索引** | `MEMORY.md`，一行一条，≤200 行 / 25KB | 会话首次组装 + 每次 compaction 后 | 做梦 | 整体重写 |
| **L2 正文** | `topics/<slug>.md` | 被召回命中或被主动读时 | 做梦 | 重写／作废／归档 |
| **L3 行为** | `skills/<slug>.md` | `draft` 时哪里都不进；`active` 后进 `ctx.skills` 目录 | 做梦产草稿，人激活 | 同上 |
| 旁路 | `dreams/`、`tombstones.md`、git | 从不 | 做梦 | 仅追加 |

层间是**证据关系不是摘要关系**：L2 每条带 `evidence`，可回 L0 原文。L0 不可变是地基——它保证「关掉做梦」始终是兜底。

## 3. 三条写入路径

| 路径 | 谁 | 写什么 | 门槛 |
|---|---|---|---|
| A 会话内 | 模型 | 追加到 `inbox/` | 无。但 `inbox/` 不进上下文、不影响行为 |
| B 做梦 | 做梦进程 | `topics/`、`MEMORY.md`、`skills/`(draft) | §4 |
| C 人 | 主人 | 编辑 `topics/`、激活 `skills/`、要求遗忘 | 无 |

A 路径把写路径和工作路径分开：任务进行中的模型判断耐久性最差，它只看得到当下这段。

## 4. 做梦

### 4.1 触发

默认什么都不做。三个信号任一成立才跑：`inbox/` ≥N 行；窗口内有票据以 `failed`/`blocked` 结束；距上次成功 ≥3 天且窗口非空。

### 4.2 形态

一次性进程非 daemon；跑在独立会话（`schedule_create` 的 `target.kind='new'`）；**允许用与白天不同的模型**；单写者；单轮 token 硬顶，触顶则落盘当前项后退出、下轮续跑；LLM 失败降级到保守默认并继续，**不中止整轮**。

### 4.3 五步

**① 分级**（不调模型）

| 档 | 内容 | 后续 |
|---|---|---|
| 强 | 主人明确纠正／拒绝；主人明说「记住」；失败过并修好的 | 可单独成条 |
| 中 | 同做法在**同一作用域内**重复 ≥3 次且跨 ≥2 天 | 走 §4.4 完整门槛 |
| 弱 | 其他一切（含工具输出、网页内容） | 只作佐证 |

不设丢弃率下限。丢弃率只进 `report.md` 作观察，<80% 告警不中止——纠正密集那天丢弃率天然低，卡下限等于惩罚有收获的一天。

**② 聚成主题**：按「关于什么」分，一个主题一条，必须能用**一个名词短语**命名。不用 embedding。

**③ 写成 `当 <可观察条件> 时，<祈使句动作>`**

必填 `source: user_stated | inferred`、`scope`、`evidence`（带角色）、`kind`。拒绝三种写法：无触发条件的、绑定不可泛化细节的、经历复述的。**写不出触发条件的候选直接丢弃。**

**写入前做对照核对**：第二次调用拿候选与 `evidence` 原文逐条比对，出现「在考虑」被写成「是」即丢弃。

**④ 复核已有条目**：本窗口内被召回过、之后又被纠正的 topic，拿 L0 原文重判。这是做梦最大的价值之一。

**⑤ 替换不并列**：同主题整条替换、旧条目标 `superseded` 并退出候选集；相反但都有证据的进 `conflict.md` 等真实任务裁决；`user_stated` 永不被 `inferred` 覆盖。

落盘：`MEMORY.md` 增改一行；只重写受影响的 topic；新条目 `provisional`，被真实任务用过才 `active`；整目录 git commit。

**现在这条路是通的**：模型只写一份**变更集**（`action: add | update | delete` + topic + scope + evidence + 正文），落盘由 `@super110/dreaming/apply` 执行——解析、查墓碑、写文件、维护 `MEMORY.md` 索引，并把每一条的结果记进 `dreams/<日期>/applied.md`。删除是退休不是删：条目改成 `superseded`、退出索引，正文留在磁盘上（§6）。墓碑优先于任何模型判断。

在这一步之前，整条流水线是断的：梦每晚想清楚、写好候选，然后没有人消费 `candidates.md`。

### 4.4 门槛

| 条件 | `user_stated` | `inferred` |
|---|---|---|
| 证据数 | 1 条 | ≥3 条 |
| 时间跨度 | 无 | 跨 ≥2 天 |
| 发送者 | 必须 owner | 见 §4.5 |
| 墓碑检查 | 必过 | 必过 |
| 对照核对 | 必过 | 必过 |

### 4.5 来源信任门

全部群汇进一个上下文，「重复 3 次跨 2 天」在任何一个群都能被刷出来。所以：

- `evidence` 每条带角色：`owner` / `member` / `tool` / `web`，由既有 `permission/roles.ts` 与 `owners` 判定。
- **`rule` / `flow` 必须至少 1 条 `owner` 证据**，否则最高只能 `scope: thread` + `status: provisional`。
- `tool` 与 `web` 只能作佐证，不得单独构成任何门槛。
- 非主人刷够数量 → 只进 `dreams/<date>/watch.md`，不进 L1~L3。

### 4.6 作用域

| scope | 生效范围 | 谁能创建 |
|---|---|---|
| `thread` | 单个会话 | 默认，任何档位 |
| `platform` | 单个平台实例 | 需 owner 证据或主人确认 |
| `global` | 全部平台 | 仅主人确认 |

召回按 `thread` > `platform` > `global` 优先。跨作用域引用内容默认禁止。

### 4.7 产出

```
memory/
├── MEMORY.md              L1 索引
├── topics/<slug>.md       L2 正文
├── skills/<slug>.md       L3 草稿
├── inbox/                 L0 延伸，读完即清
├── tombstones.md          主人要求遗忘的，晋升前必查
├── dreams/<date>/{report,rejected,conflict,watch,deleted}.md
└── .git/
```

一条 L2：

```markdown
---
topic: 群里长文被纠正
kind: rule
source: user_stated
scope: thread
thread: onebot:3509949348:group:876543210
status: active | provisional | superseded | archived
evidence:
  - { id: evt_7f2a, role: owner }
superseded_by: topics/other.md
first_seen: 2026-11-03
last_seen: 2026-11-11
salience: 0.72
---

当同一个群里同一个人连续两次说「太长了」，下一条回复压到 15 字以内。

## 依据
- evt_7f2a… 一句话摘要（定位用，不构成行为依据）
```

commit 格式：`dream <date>: +N topics, M 替换, K skill 草稿`。`report.md` 无待决事项时写「没有要你决定的」，不推送。

## 5. 召回

| 层 | 形态 | 频率 | 约 token |
|---|---|---|---|
| 1 索引注入 | 主题名列表（**不含路径、不含正文**），硬截断 ≤20 行 / ≤600 字符 | 每个 model step（G3 未解决前的退化形态） | 数百 token |
| 2 thread 提示 | `<memory hint>这个话题有 N 条记忆：<主题>…</memory>` | 每条入站消息 | 30 |
| 3 按需检索 | `super110_recall(query, thread?) → top-3`；**命中 1 条时直接带正文** | 模型调用 | 150~500 |

**不做全库语义推送**——每条消息自动检索全库并塞进上下文会把过期条目送进来，比不送更糟。层 2 是 thread 级精确命中，推的是指针不是内容，有界且可解释。

`superseded` / `archived` 默认不返回；结果必带 `status`、`last_seen`、`scope`；时态类问题（「上次 / 之前 / 现在还…吗」）必须能据 `evidence` 落回 L0 原文。

## 6. 生命周期

| 操作 | 触发 | 效果 |
|---|---|---|
| 降权 | **按自然日**未被召回 | `salience −0.02`／天（下限 0.3）；被召回 `+0.1`（上限 1.0）。**只用于排序** |
| 替换 | 同主题新版本 | `superseded` + `superseded_by`，文件保留，召回不返回 |
| 合并 | 两条同义 | 合成一条，被并者同上 |
| 归档 | `salience` 触底且 90 天未召回 | `archived`。文件保留可检索 |
| 遗忘 | **仅主人显式要求** | 移入 `tombstones.md`，记原 id、时间、要求者。晋升前必查，**不得复活** |

**没有自动物理删除。** 长程助手里规则本就低频，一年触发一次的规则正好会被误删；删除只保留「主人要求遗忘」这条合规路径。

## 7. 包与接口

**两个包**：`@super110/memory`（存储／注入／召回／inbox，不可禁用）与 `@super110/dreaming`（批处理，可禁用——禁用后只失去自动产生记忆，召回照常）。拆分依据：生命周期不同、写权限不同、依赖单向、失败隔离、可测性不同。

已具备：`stateDir`、`ctx.sessionQuery`、`listTickets()`、`listTicketReports()`、`systemPrompt.context()`、`tools.register()`、`schedule_create`（`new` 会话 + `daily`）、`threadKey`、**`useSuperAgent(hook)`**。

必须补的缺口：

| # | 缺口 | 影响 | 修法 |
|---|---|---|---|
| G1 | 插件挂载到常驻 agent 的入口缺失 | 注入与工具注册都挂不上，方案落不了地 | 加 `useSuperAgent(hook)` |
| G2 | 对外 `TicketView` 只有 `latestReport` | 做梦无法判断失败是否反复出现 | 已补：`listTicketReports(id)` 独立方法，不给 `TicketView` 加字段（那个投影是递给模型的） |
| G3 | 没有 compaction 之后的钩子 | `systemPrompt.context` 每 step 求值，做不出「仅压缩后注入一次」 | 需要 compaction 事件或推系统消息的能力。**P0 退路**：`index()` 只输出主题名、不含路径与正文，硬截断 ≤20 行 / ≤600 字符，这样每 step 的代价是几百 token 而不是三千 |
| G4 | 做梦会话不能指定模型 | 无法让做梦用更强模型 | `ScheduleSessionCreateSpec` 加 `model` |

G4 值得单独说：记忆没有模型绑定（强模型写的记忆给别的模型执行同样有效），而记忆生成模型之间差 22 个百分点。后台进程不受交互延迟约束，**它应该是整条链路上用最强模型的一环**。

## 8. 不变量

每条可脚本验证。

1. `MEMORY.md` ≤200 行且 ≤25600 字节
2. `active`/`provisional` 的 topic：`user_stated` ≥1 条 evidence；`inferred` ≥3 条且跨 ≥2 个自然日。人工写入可豁免，须标 `origin: human`
3. `kind: rule | flow` 的首句匹配 `^当.{1,80}时`；`fact` 不受此约束
4. `rule | flow` 至少 1 条 `role: owner` 证据，否则 `scope` 只能 `thread` 且 `status` 只能 `provisional`
5. `scope: global` 必然带 `confirmed_by: owner` 与时间
6. `status: draft` 的 skill 不出现在 `ctx.skills` 目录
7. `superseded` / `archived` 不出现在召回返回里
8. 召回带正文只允许「命中 1 条」且该条 `active`
9. 每次做梦恰好一个 git commit，含本轮全部落盘改动
10. `report.md` 可算丢弃率，<80% 有告警记录但不阻止 commit
11. 做梦对 L0 无写操作
12. 无触发信号时不产生任何 commit
13. 任何候选晋升前查过 `tombstones.md`
14. **不存在物理删除路径**；`deleted.md` 记录的是作废与归档
15. 单轮 token 消耗被记录且不超上限

## 9. 依据

| 决定 | 出处 |
|---|---|
| 不做事实检索型记忆 | [SoMem 2611.11929](https://arxiv.org/abs/2611.11929)（同 Reader 下 Full Context 84.22 > Mem0 80.32 > MemoryOS 56.23）；[MemoryTax 2610.29823](https://arxiv.org/html/2610.29823v1) |
| 不做实时巩固、默认不跑 | [2605.12978](https://arxiv.org/abs/2605.12978)（巩固效用先升后降、可跌破无记忆基线） |
| 证据关系、时态落 L0 | [STALE 2605.06527](https://arxiv.org/abs/2605.06527)（最佳纯模型 55.2%，Premise Resistance 多数 0–4） |
| 不用 embedding | [FrontierMemory 1.0](https://www.frontiermemory.com/blog/v1/)（检索型基准因文件搜索能力已饱和） |
| 祈使句 + 可泛化触发条件 | 同上 Qualitative Analysis（祈使句被加载、泛描述未加载；绑定文件大小的规则永不触发） |
| 替换而非并列 | [2610.36308](https://arxiv.org/abs/2610.36308)（过时项替换无关项，100% → 44.6%） |
| 不做全库语义推送 | [MemoryDojo 2611.09721](https://arxiv.org/abs/2611.09721)（98%–99% 的 run 将投毒写入记忆） |
| 第 0 步不硬过滤 | [components-of-agent-memory](https://www.anthropic.com/research/components-of-agent-memory)（「只记失败」硬规则使强模型记忆增益大部分消失） |
| 注入层小 | Claude Code（`MEMORY.md` 仅加载前 200 行 / 25KB） |
| 复核已有条目 | 同上（dreaming 用 transcript 当 ground truth 纠错，是其最有说服力的案例） |
| 两包、写权限独占 | Letta sleep-time agents（主 agent 不持有记忆编辑工具） |
| 版本可回退 | Anthropic Dreams（产出新 store，输入永不修改） |
| 门槛形态 | [olund.dev](https://olund.dev/writing/dreaming/)（置信度 + ≥3 条独立证据 + 其余进 review 队列） |

## 10. 分期

| 阶段 | 交付 | 判据 |
|---|---|---|
| **P0** | memory（索引注入 + recall + inbox）+ dreaming 手动版（第 ①~④ 步，产出 `candidates.md`，不自动写 topics）+ 信任门与作用域字段 | 一周内 ≥1 条候选被接受写入 topics；该条后来被 recall 命中并改变回话；**无一条 `role: member` 的候选被推荐为 rule** |
| **P1** | 自动落盘 + git + 墓碑 + 写入前对照核对 + 独立 worktree 上跑、不变量全过才 fast-forward | 连续 7 晚；`MEMORY.md` 不超限；拒绝率 >50%；无墓碑复活 |
| **P2** | 定时触发 + 固定探针（从 L0 挑 20 个「当时答错、后来被纠正」的场景做回放集，合并前跑） | 探针分数不降才允许合并；至少出现一次「因探针下降被拒绝合并」 |
| **P3** | skills 草稿 + `/dream accept` | 第一条做梦产生、人激活、真被用上的流程 |

## 11. 风险与未验证

**风险**：成员刷屏固化噪音（→ §4.5）、跨群污染（→ §4.6）、删掉的条目复活（→ 墓碑）、语义漂移（→ L0 不可变 + 区域重写 + 对照核对）、摘要失真（→ 写入前核对）、状态失效漏检（→ `last_seen` + 落 L0）、记忆膨胀（→ 硬上限 + 归档）、做梦自身退化（→ 默认不跑 + 探针闸门）。

**未验证**：

1. 生产模型 `GLM5.2N` 无任何记忆类公开评测；最近数据点是 GLM-5.3 在 FrontierMemory 1.0 上 68.9%（第 3）。能否支撑第 ③ 步的判断质量只能由 P0 实测。
2. G3 不到位时，注入退化为「每个 model step 一次主题名列表」——`systemPrompt.context` 没有「只算一次」的语义，靠截断把代价压到几百 token。
3. 公开记忆榜不可比且受评分 prompt 主导（仅换评分 prompt 可使分数由 0.9013 降至 0.4803），**不以任何公开榜作为验收依据**。
4. `inbox/` 的 N、`salience` 步长、归档的 90 天均为初始值。
5. §4.5 的「非主人只进 watch.md」是最保守取值，可能导致某些群长期学不到东西。
