# Super-110 记忆与做梦 · 设计规格

审计版。只描述最终设计，不含演进过程。每条设计决定都能在 [§12 依据](#12-依据) 找到出处。

- 适用系统：Super-110 —— 一个常驻单会话、跨多平台（QQ / Discord / GitHub / 飞书 …）的机器人，内嵌 DeepSeek Harness。
- 文档日期：2026-11-11。

## 0. 范围

**要解决的两件事**

1. 常驻会话被 compaction 有损压缩后，经验不丢。
2. 经验能变成**可执行的行为修正**（下次遇到同一情形动作不同）。

**明确不解决**

| 不做 | 理由 |
|---|---|
| 事实检索型记忆（"用户的生日是哪天"） | 当代强模型直接读原文的基线已经压过多数专用记忆系统（[§12.E1](#12-依据)）；110 原文读得完的部分不值得固话 |
| 跨 agent / 跨部署共享记忆 | 无此需求 |
| 权重更新、微调、训巩固器 | 无可重复采样的任务流与端到端 reward，硬上等于拿生产流量当训练集 |
| 实时（每次交互后）巩固 | 已量化证明会让效用跌破无记忆基线（[§12.E2](#12-依据)） |

## 1. 术语

| 词 | 含义 |
|---|---|
| **做梦（dreaming）** | 一次离线的批处理：读 L0，过门槛提炼，写 L1~L3，产出快照 |
| **记忆（memory）** | L0 到 L3 四层内容的统称，不含做梦过程本身 |
| **证据（evidence）** | L0 里一条事件的 id。L2 的每一条都必须带它 |
| **作废（supersede）** | 旧条目仍在，标 `status: superseded`，召回默认不返回 |
| **清除（purge）** | 物理删除文件，靠 git 兜底 |

## 2. 记忆分层

分层依据只有一条：**进不进模型上下文**。

| 层 | 内容 | 进上下文 | 写者 | 允许修改 |
|---|---|---|---|---|
| **L0 原始记录** | DSH session 事件、票据与报告、`inbox/` 原始行 | 否。仅做梦与排查时读 | 系统 | **仅追加**，无 update、无 delete |
| **L1 索引** | `MEMORY.md`，一行一条，硬上限 200 行 / 25KB | 是，每个 model step | 做梦 | 整体重写 |
| **L2 正文** | `topics/<slug>.md` | 仅被召回命中或被模型主动读时 | 做梦 | 整体重写、作废、清除 |
| **L3 行为** | `skills/<slug>.md` | `status: draft` 时**哪里都不进**；`active` 后进 `ctx.skills` 目录 | 做梦产出草稿，人激活 | 同上 |
| 旁路 | `dreams/<date>/`、git 历史 | 从不 | 做梦 | 仅追加 |

**层间关系是证据关系，不是摘要关系**：L2 的每条带 `evidence: [eventId…]`，指向 L0 的原文。取不到最新证据时模型只能凭旧前提作答，这是当前模型最弱的一环（[§12.E3](#12-依据)）。

**L0 不可变**是整个设计的地基：它保证「关掉做梦」始终是可用兜底，也保证任何一条抽象层结论都能被追溯和推翻。

## 3. 三条写入路径

| 路径 | 谁 | 写什么 | 门槛 |
|---|---|---|---|
| A 会话内 | 模型 | 追加一行到 `inbox/` | **无**。但 `inbox/` 不进任何上下文，不影响行为 |
| B 做梦 | 做梦进程 | `topics/`、`MEMORY.md`、`skills/`(draft) | 见 §4.3 四步闸门 |
| C 人 | 主人 | 直接编辑 `topics/`、激活 `skills/` | 无 |

**A 路径的意义**：把写路径和工作路径分开。任务进行中的模型判断耐久性最差——它只看得到当下这一段，看不见一周后还有没有用。所以它只能往收件箱扔，不能直接改长期记忆。

## 4. 做梦

### 4.1 触发

默认行为是**什么都不做**。三个信号任一成立才跑：

- `inbox/` 累积 ≥ N 行
- 窗口内有票据以 `failed` / `blocked` 结束
- 距上次成功做梦 ≥ 3 天且窗口非空

**没有信号不跑。** 空轮不产出任何东西，只会把已有记忆再改写一遍——纯风险无收益（[§12.E4](#12-依据)）。

### 4.2 执行形态

| 项 | 决定 |
|---|---|
| 进程形态 | 一次性进程，非 daemon。跑完退出 |
| 隔离 | 跑在独立会话（`schedule_create` 的 `target.kind = 'new'`），不污染主会话 |
| 并发 | 单写者。只有一台机器／一个进程允许写 `memory/` |
| 预算 | 单轮 token 上限硬顶；触及上限时**完成当前项的落盘后退出**，记录 overrun，下一轮接着做 |
| 失败策略 | 任何 LLM 调用失败一律降级到保守默认并继续，**不中止整轮**。一次中止丢一天，一个保守默认只丢一条 |
| 时区 | 部署本地时区，固定时刻（默认 03:00） |

### 4.3 四步

**第 0 步 · 扔**（规则过滤，不调用模型）

只保留三类事件，其余全部丢弃：

| 保留 | 依据 |
|---|---|
| 有人明确纠正或拒绝过的 | 唯一免费、自带标签的信号 |
| 失败过并修好的（有退出码 / 报错 / diff） | 程序化证据，模型编不出来 |
| 同一种做法重复出现 ≥3 次的 | 单次经历不构成流程 |

- **丢弃率目标 ≥90%，硬下限 80%。** 低于 80% 视为判据失效，本轮中止并告警，不进入后续步骤。
- 丢弃率参照：真实流量噪声高于人工构造的轨迹池（后者 665 条里只有 219 条相关，即丢弃 67%）。

**第 1 步 · 聚成主题**

- 按「这件事是关于什么」分，不按时间分。
- 每个主题必须能用**一个名词短语**命名（例：`群里发长文被纠正`）。
- 命名不出来的，退回第 0 步丢弃。
- 不使用 embedding / 向量检索。依据：检索型基准已被「现代 harness 用 bash 搜自己的文件」打平（[§12.E5](#12-依据)）。

**第 2 步 · 写成带触发条件的祈使句**

硬格式：

```
当 <可观察的触发条件> 时，<祈使句动作>
```

- 必须拒绝：无触发条件的（「要简洁一点」）、绑定不可泛化细节的（「如果文件是 6,922 字节」）、经历复述（「8 月 3 号被骂了一次」）。
- **写不出触发条件的候选直接丢弃**，不降级保存。
- 每条带 `evidence`（≥3 条，跨 ≥2 天）与 `kind: fact | rule | flow`。
- `fact` 只进 L2，不进 L1 索引，不进注入层。

依据：任务 agent 只会加载写成祈使句的记忆，泛描述一条都不会被加载；绑定具体条件的记忆在新任务上永不触发（[§12.E6](#12-依据)）。

**第 3 步 · 替换，不并列**

- 同主题存在旧条目 → 整条替换，旧条目标 `superseded` 并退出召回候选集。
- 语义相反但双方都有证据 → 两条都进 `dreams/<date>/conflict.md`，等下一次真实任务裁决，不猜。
- 无证据支撑的老条目 → 降权（见 §6）。

依据：旧版本是最强干扰项，等长证据里把无关项换成过时项会让准确率从 100% 掉到 44.6%（[§12.E7](#12-依据)）。

**第 4 步 · 出索引与快照**

- `MEMORY.md` 增加／更新一行：`<主题> → topics/<slug>.md`。
- **只重写受本轮证据影响的 topic**，不做全库重排。
- 新条目 `status: provisional`，被真实任务用过才转 `active`。
- 整个 `memory/` 目录 git commit，旧 commit 即回滚点。
- 被拒候选写 `dreams/<date>/rejected.md`（候选 + 拒因），删除操作写 `deleted.md`。

### 4.4 产出清单

每次做梦产出（全部为纯文本，无数据库）：

```
memory/
├── MEMORY.md                     L1，注入层
├── topics/<slug>.md              L2，正文
├── skills/<slug>.md              L3，草稿（status: draft 不生效）
├── inbox/                        L0 延伸，读完即清
├── dreams/<date>/
│   ├── report.md                 给人看的一页（含丢弃率、通过率、改动统计）
│   ├── rejected.md               被拒候选与拒因
│   ├── conflict.md               待裁决冲突
│   └── deleted.md                删除记录与依据
└── .git/
```

- `report.md` 无待决事项时写明「没有要你决定的」，**不推送通知**。
- commit message 格式：`dream <date>: +N topics, M 替换, K skill 草稿, -P 降权`。

**制品形态**（L2 一条的完整结构）：

```markdown
---
topic: 群里长文被纠正
kind: rule
status: active | provisional | superseded
evidence: [evt_7f2a…, evt_91c4…, evt_b83d…]
first_seen: 2026-11-03
last_seen: 2026-11-11
superseded_by: topics/other.md   # 仅 status=superseded
salience: 0.72
---

当同一个群里同一个人连续两次说「太长了」，下一条回复压到 15 字以内。

## 依据
- evt_7f2a… 一句话摘要（定位用，不构成行为依据）
```

## 5. 召回

### 5.1 三层

| 层 | 形态 | 频率 | 约 token |
|---|---|---|---|
| **1 常驻指针** | 一段固定文本：「你有一份长期记忆，索引在 `<path>/MEMORY.md`；需要回忆结论、规矩、被纠正过什么时用 `super110_recall` 查，不要凭印象答」 | 每个 model step | 40 |
| **2 thread 提示** | `<memory hint>这个话题有 N 条记忆：<主题1> / <主题2></memory>`，仅当该 `threadKey` 有记录时出现 | 每条入站消息 | 30 |
| **3 按需检索** | `super110_recall(query, thread?) → [{topic, gist, path, status, last_seen, evidence[]}]`，top-3，**不含正文** | 模型主动调用 | 150 |

模型据 `path` 用文件读工具取全文；据 `evidence` 可回 L0 取原文。

### 5.2 硬约束

| 约束 | 说明 |
|---|---|
| 不注入 `MEMORY.md` 正文 | 全量注入约 3000 token/step，且指令越长遵循度越低 |
| 不做自动语义推送 | 「每条消息自动检索并塞进上下文」会把过期条目送进来，比不送更糟；失败点在「用」不在「找」（[§12.E8](#12-依据)） |
| `superseded` 默认不返回 | 旧版本退出召回候选集是召回层的责任 |
| 结果必带 `status` 与 `last_seen` | 让模型能判断新旧 |
| 时态类问题必须能落 L0 | 问题含「上次 / 之前 / 现在还…吗」时，模型应据 `evidence` 取原文。这是当前模型在「拒绝过期前提」上最弱一环的唯一可行补法（[§12.E3](#12-依据)） |

### 5.3 注入实现

- 层 1 用 `ctx.systemPrompt.context({ text: () => … })` 注册：**每个 model step 重新求值，空串自动消失**，不会留下过期段落。宿主已支持（现网 `super110:situation` 即用此形态）。
- 层 2 走同一机制，按当前 `threadKey` 渲染。

## 6. 生命周期

| 操作 | 触发条件 | 效果 |
|---|---|---|
| **降权** | 每轮未被召回 | `salience -= 0.02`（下限 0.3）；被召回则 `+= 0.1`（上限 1.0） |
| **替换** | 同主题新版本 | 旧条目 `status: superseded` + `superseded_by`；文件保留，召回不返回 |
| **合并** | 两条同义 | 合成一条，被并者标 superseded 并指向它 |
| **清除** | `salience < 0.3` 且 90 天未被召回 | 物理删除文件；git 历史保留，`git show <sha>:topics/x.md` 可取回 |

- 三种删除都写 `dreams/<date>/deleted.md`：删了什么、因为什么、依据哪些 event id。
- **不删除**：L0 全部、git 历史、未处理的 `inbox/` 行。

## 7. 包与接口

### 7.1 两个包

| | `@super110/memory` | `@super110/dreaming` |
|---|---|---|
| 职责 | 存储、注入、召回、`inbox` 追加 | 批处理：读 L0、过闸门、写 L1~L3、出快照 |
| 提供 | `ctx.super110.memory`：`index()` / `recall(q)` / `hint(thread)` / `appendInbox(line)`；`super110_recall` 工具 | `super110_dream` 工具；定时任务 |
| 读 | `MEMORY.md`、`topics/` | 以上全部 + `ctx.sessionQuery` + 票据 |
| 写 | 仅追加 `inbox/` | `topics/`、`MEMORY.md`、`skills/`、`dreams/`、git |
| 可单独禁用 | 否（禁用即无记忆） | 是（禁用后仅失去「自动产生记忆」，召回照常） |

拆分依据：生命周期不同（每 step vs 一次性）、写权限不同、依赖单向、失败隔离、可测性不同。

### 7.2 依赖的宿主能力

| 能力 | 宿主来源 | 状态 |
|---|---|---|
| 数据目录 | `ctx.super110.stateDir` | 已具备 |
| 读历史会话（按时间范围 / 事件类型 / 文本） | `ctx.sessionQuery.filterSessions` / `readSession` / `filterEvents` | 已具备 |
| 读票据 | `ctx.super110.listTickets()` / `getTicket()` | 已具备 |
| 每 step 重算的注入 | `ctx.systemPrompt.context({ text: () => … })` | 已具备 |
| 注册工具 | `agentCtx.tools.register()` | 已具备 |
| 独立会话 + 定时 | `schedule_create`，`target.kind='new'` + `timing.kind='daily'` | 已具备 |
| 线程身份 | `threadKey` / `threadLabel` | 已具备 |
| **插件挂载到常驻 agent 的入口** | — | **缺失**。`installTools` 是硬编码闭包，外部包拿不到 `agentCtx`。需新增 `useSuperAgent(hook)` |
| **票据报告历史** | — | **缺失**。对外 `TicketView` 只有 `latestReport`，内部 `Ticket` 有 `reports[]`。需暴露 `reports` |

### 7.3 已知限制

- `ScheduleSessionCreateSpec` 只有 `cwd` 与 `agentPreset`，**不能为做梦会话单独指定模型**。接受：换模型会让「为什么这条过了那条没过」无法归因；要省成本应缩输入规模，不是换模型。
- git 不可用时降级为「每次做梦存一份全量快照目录」，放弃 `git diff` / `git revert`，改由 `dreams/<date>/` 目录对比。

## 8. 不变量

以下每条都可用脚本验证，是审计的主要对象。

| # | 不变量 |
|---|---|
| 1 | `MEMORY.md` 行数 ≤200 且字节数 ≤25600 |
| 2 | 每条 `topics/*.md`（`active`/`provisional`）含 `evidence` 数组，长度 ≥3，且 `first_seen` 与 `last_seen` 跨 ≥2 个自然日；人工直接写入的条目可豁免，但须标 `origin: human` |
| 3 | 每条 `topics/*.md` 正文首句匹配 `^当.{1,80}时`（可正则粗检；不匹配即视为格式违规） |
| 4 | `status: draft` 的 `skills/*.md` 不出现在 `ctx.skills` 的目录输出中 |
| 5 | `status: superseded` 的条目不出现在 `super110_recall` 的任何返回里 |
| 6 | `super110_recall` 的返回不含条目正文，只有 `topic`/`gist`/`path`/`status`/`last_seen`/`evidence` |
| 7 | 每次做梦产生恰好一个 git commit，且该 commit 包含本轮全部落盘改动 |
| 8 | 每次做梦产出 `report.md`，其中可计算出丢弃率，且 ≤80% 时该轮**不产生 commits** |
| 9 | 做梦对 L0 无写操作（session log、票据、`inbox/` 原始行除清空消费位外不变更） |
| 10 | 无触发信号时，做梦不产生任何 commit |
| 11 | 常驻注入的文本长度 ≤200 字符 |
| 12 | 单轮做梦的 token 消耗被记录且不超过配置上限 |
| 13 | `deleted.md` 在发生任何 purge 时必然存在，且每条记录含 `evidence` |

## 9. 验收与分期

| 阶段 | 交付 | 通过判据 |
|---|---|---|
| **P0** | `@super110/memory`（注入 + recall + inbox）+ `@super110/dreaming` 手动版（只跑第 0~2 步，产出 `candidates.md`，**不自动写 topics/**） | 一周内：至少 1 条候选被接受并写入 `topics/`；该条后来被 recall 命中并改变了回话 |
| **P1** | 候选自动落盘（过闸门直接写）+ git + `rejected.md` / `deleted.md` | 连续 7 晚；`MEMORY.md` 不超限；拒绝率 >50% |
| **P2** | 定时触发 + 影子层记分（`provisional` 靠真实任务转正） | 至少出现一次「新快照被 revert」的记录——没有 revert 过说明验收没在工作 |
| **P3** | `skills/` 草稿 + `/dream accept` 激活 | 第一条由做梦产生、经人激活、真被用上的流程 |

P0 的人工闸门放在**落盘前**而非激活前：起步阶段尚未校准「什么算一条好记忆」，让模型直接改 L1 等于拿真实记忆做实验。判准后再把闸门后移。

## 10. 已知风险

| 风险 | 影响 | 现有缓解 |
|---|---|---|
| 抽象层语义漂移 | 记忆越长越差，可跌破无记忆基线 | L0 不可变；只做区域重写；每轮必删；旧版退出候选集 |
| 会话内写入污染 | 垃圾进长期记忆 | A 路径只进 `inbox/`，不进上下文，不进 L1 |
| 投毒 / 误信 | 错误前提扩散 | 第 0 步只收「被纠正 / 失败过 / 重复 ≥3 次」三类；每条带 evidence 可回原文核对 |
| 状态失效漏检 | 用旧事实回答新问题 | 召回返回 `last_seen`；时态类问题必须能落 L0 |
| 记忆膨胀 | 噪声挤掉信号 | `MEMORY.md` 硬上限；salience 衰减；purge |
| 做梦自身退化 | 每轮改写引入失真 | 默认不跑；失败降级不中止；git revert 兜底 |
| 生产模型能力未知 | 无公开数据支撑设计选型 | 见 §11 |

## 11. 未验证事项

1. 生产模型 `GLM5.2N` 没有任何记忆／持续学习类公开评测数据。GLM-5.2 官方 benchmark 表不含记忆项。**「本模型是否足以支撑 §4.3 第 2 步的判断质量」目前无法回答，只能由 P0 实测。**
2. 层 2（thread 提示）依赖 §7.2 那个缺失的挂载入口。若入口延后提供，第一版只做层 1 + 层 3。
3. 公开记忆排行榜之间不可比，且受评分 prompt 主导（[§12.E9](#12-依据)）。本设计**不以任何公开榜作为验收依据**。
4. `inbox/` 的 N 值、`salience` 的衰减步长、`purge` 的 90 天，均为初始值，需 P1 后按实测调整。

## 12. 依据

每条设计决定对应的证据。均为 2025–2026 年公开发表的工作。

| 编号 | 支撑的设计决定 | 出处 |
|---|---|---|
| E1 | §0 不做事实检索型记忆 | SoMem（[arXiv 2611.11929](https://arxiv.org/abs/2611.11929)）：同一 Reader 下 Full Context 84.22 高于 Mem0 80.32、A-MEM 60.06、MemoryOS 56.23；MemoryTax（[arXiv 2610.29823](https://arxiv.org/html/2610.29823v1)）：Mem0 仅在弱模型上胜过 full context，且 build 成本超过一次 full-context rollout |
| E2 | §0 不做实时巩固；§4.1 默认不跑 | Useful Memories Become Faulty（[arXiv 2605.12978](https://arxiv.org/abs/2605.12978)）：巩固效用先升后降、可跌破无记忆基线；ground-truth 巩固使 GPT-5.4 在原本可解的 ARC-AGI 题上失败 54%；episodic-only 对照组与各种巩固器打平 |
| E3 | §2 层间为证据关系；§5.2 时态问题落 L0 | STALE（[arXiv 2605.06527](https://arxiv.org/abs/2605.06527)）：Implicit Conflict 下最佳纯模型 55.2%，Premise Resistance 多数 0–4 分 |
| E4 | §4.1 无信号不跑 | 同 E2；另：CL-Bench 中 ACE 成本最高（$62.8）而 normalized gain 仅 8.6% |
| E5 | §4.3 第 1 步不用 embedding | Letta FrontierMemory 1.0（[frontiermemory.com](https://www.frontiermemory.com/blog/v1/)）：LoCoMo／LongMemEval 因现代 harness 可用文件搜索而基本饱和 |
| E6 | §4.3 第 2 步祈使句 + 可泛化触发条件 | 同上 Qualitative Analysis：祈使句 skill 描述被加载，泛描述未被加载；绑定文件大小的规则在新任务上永不触发 |
| E7 | §4.3 第 3 步替换而非并列 | When Retrieval Is Not Enough（[arXiv 2610.36308](https://arxiv.org/abs/2610.36308)）：等长证据里以过时项替换无关项，Qwen2.5 由 100% 降至 44.6% |
| E8 | §5.2 不做自动语义推送 | 同上（gold-assisted 审计确认检索含最新陈述仍失败）；MemoryDojo（[arXiv 2611.09721](https://arxiv.org/abs/2611.09721)）：未优化投毒在四个系统 98%–99% 的 run 中被写入记忆 |
| E9 | §11.3 不以公开榜验收 | LongMemEval 官方 judge 为 gpt-4o-2024-08-06；独立复现显示仅更换评分 prompt 即使分数由 0.9013 降至 0.4803，而更换 judge 模型仅影响 1–2 点 |
| E10 | §3 A 路径只进 inbox | Components of agent memory（[anthropic.com](https://www.anthropic.com/research/components-of-agent-memory)）：Sonnet 3.7 逐回合记录可得信息写出 413 个记忆文件仅获 1 枚徽章；给「只记失败」的硬规则使 Opus 5／4.7 记忆收益大幅下降 |
| E11 | §2 注入层小、细节按需读 | Claude Code 文档：`MEMORY.md` 仅加载前 200 行 / 25KB，超限写入返回错误 |
| E12 | §4.3 第 0 步门槛形态 | 自建系统实践（[olund.dev](https://olund.dev/writing/dreaming/)）：置信度阈值 + ≥3 条独立支持事件 + 其余进 review 队列；「不是两个事件不算证据，而是两个事件不足以跳过人」 |
| E13 | §7.1 两个包、写权限独占 | Letta sleep-time agents：主 agent 不持有记忆编辑工具，写权限独占给后台 agent；Anthropic 的 memory store 与 dreams 为两个独立能力 |
| E14 | §4.3 第 4 步版本可回退；§7.1 失败隔离 | Anthropic Dreams：产出为**新的** memory store，输入 store 永不修改，可对 pre/post 分别跑评估后决定是否采用 |

调研原文见 [docs/research/](../research/)。
