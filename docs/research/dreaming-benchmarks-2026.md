# 记忆与持续学习实测榜单（2026-11-11 抓取）

用途：给 Super-110 的「做梦」设计提供**可直接引用**的数字。每条数据都标明来源与「这个数字在什么设置下得到」。抓取日期 2026-11-11。

## 阅读前必看：三条口径警告

1. **同一个模型在不同榜上的名次不能混着引用。** FrontierMemory 让记忆生成模型写记忆、再由固定任务 agent 去做题；STALE 是纯问答式探测；CL-Bench 是连续任务序列的累积增益；LongMemEval-S 是 500 题问答。它们的「分数」不是同一个物理量。
2. **judge 会改变名次。** LongMemEval 的官方 autoeval 是 gpt-4o-2024-08-06；用别的 judge 打出的分属于另一个可比类（下面第 4 节把每家 judge 逐个列了）。
3. **二手报道会走样。** 本报告优先引官方源；凡是与官方不一致的流传数字，单列一节核对（第 1.4 节就是这次最关键的一次核对）。

---

## 1. FrontierMemory 1.0（Letta Research，2026-10-21）

官方：[frontiermemory.com/blog/v1](https://www.frontiermemory.com/blog/v1/)；榜单站点 [frontiermemory.com](https://www.frontiermemory.com/)。二手：[aicoder.com](https://aicoder.com/news/news-20261022-letta-frontiermemory-agent-memory-benchmark)、[newruntime.com](https://newruntime.com/posts/introducing-frontiermemory-a-new-way-to-evaluate-agent-43a03f/)、[fireworks.ai](https://fireworks.ai/specialized-intelligence-index/benchmarks/rsi/frontiermemory)。

### 1.1 它测的是什么

给 agent 一批**过去的轨迹**，让它写出记忆（或 skills），然后用「这段记忆能帮多少新任务」打分。任务是从 DeepSWE、SkillsBench、AutomationBench、APEX-Agents、EnterpriseOps-Gym 里人工改写出来的**有状态任务**——每个任务都需要只有早期轨迹才有的东西：任务未明说的契约、用户偏好、环境里不显眼的属性（[官方博客](https://www.frontiermemory.com/blog/v1/)、[fireworks.ai](https://fireworks.ai/specialized-intelligence-index/benchmarks/rsi/frontiermemory)）。

记忆分三类：**task memory**（任务专属契约，例如 Word2Vec 流程里 omit.txt 列出的文件要跳过）、**user memory**（从历史反馈推出的偏好，例如 changelog 一行一条、最新在前）、**environment memory**（工作区或领域工具的非显然属性，例如电网限值在 config/grid/.env.local）（[官方博客](https://www.frontiermemory.com/blog/v1/)）。

### 1.2 设置（引用时必须一起给）

- **任务数 15**；每个任务另做了「gold memory」验证任务在有记忆时确实可解（[官方博客](https://www.frontiermemory.com/blog/v1/)）。
- 轨迹池共 **665 条，其中只有 219 条与评测任务相关**；轨迹来自 HarborIndex 与 DeepSWE，另用多个 harness（Codex、Claude Code、OpenHands 等）跑下游任务生成，用户记忆那部分用模拟用户生成（同上）。
- **记忆由 Letta Dream harness 用 7 个模型分别生成**（Opus 5.5、GPT-6.1 Sol、GLM 5.3、Kimi K3、Gemini 4 Argon、Muse Wonder、Grok 4.7）；记忆生成好之后插进跑在 **Letta Code** 上的任务 agent（同上）。
- 任务 agent 用 Opus 5.5 与 GPT-6 Sol 在 **5 档 reasoning effort（low→max）**各跑一遍，榜上取「两者在 max effort 下的较好者」（同上）。
- **每个数字是 3 次独立运行的均值 ±1 样本标准差**（同上）。
- 成本口径：只算任务模型的估算成本，**排除 dreaming 成本**；无 usage 的 trial 不计入该 effort 的成本均值（同上，Figure 1 说明）。
- 质量前处理：15 个任务都经过至少两名 Letta 研究者人工复核；他们发现**原本保留的源任务里有 53% 的 verifier 是坏的**（检查任务没要求的东西、因格式拒收正确答案、要求工具不允许的操作），这些 verifier 被修好后才进基准（同上）。

### 1.3 模型榜（记忆生成质量）

| 名次 | 记忆生成模型 | 报告 effort | 分数（3 次均值） | 每任务成本 |
|---|---|---|---|---|
| 1 | Opus 5.5 | max | **73.3%** | $3.42 |
| 2 | Kimi K3 | max | 71.1% | $4.16 |
| 3 | GLM-5.3 | max | **68.9%** | $4.08 |
| 4 | Gemini 4 Argon | high | 64.4% | $1.05 |
| 5 | Muse Wonder | xhigh | 51.1% | $3.56 |
| 6 | GPT-6.1 Sol | max | 51.1% | $4.00 |
| 7 | Grok 4.7 | xhigh | 37.8% | $3.70 |

（数据与 effort 标注见[官方博客](https://www.frontiermemory.com/blog/v1/)；「Mean ±1 sample SD across 3 independent runs」是原文标注。）

### 1.4 ⚠️ 核对「Opus 5.5 与 GLM-5.3 并列 73.3%」这条

**这条在 FrontierMemory 1.0 官方榜上是错的。** 官方 1.0 博客给出的是：Opus 5.5 = **73.3%**（第 1），GLM-5.3 = **68.9%**（第 3），中间还有 Kimi K3 71.1%（[官方博客](https://www.frontiermemory.com/blog/v1/)）。

73.3% 这个数确实出现在两处，但都不是「GLM-5.3 并列」：
- **harness 榜**里，Opus 5.5 记忆 + Opus 5.5 任务 + Letta Dream harness = **73.3%**，是那一组的第 1（[官方博客](https://www.frontiermemory.com/blog/v1/)，Figure 2）。
- **二手报道**说「leaderboard lists Opus 5.5 and GLM-5.3 at 73.3%, with average task costs of $2.80 and $3.58」（[newruntime.com](https://newruntime.com/posts/introducing-frontiermemory-a-new-way-to-evaluate-agent-43a03f/)）——但它的成本（$2.80/$3.58）与官方 1.0 的 $3.42/$4.08 都对不上，且另外两个站点把版本号写成 **v1.1**（[atlas.village.dev](https://atlas.village.dev/benchmarks/frontiermemory-1-1)）。合理推断这是**另一个版本（v1.1）或二手转述错误**，但**我没读到 v1.1 的官方页面**，所以无法确认。

**结论：引用必须带版本号。** 若写「GLM-5.3 与最强模型并列」，在 1.0 上是**事实错误**。

### 1.5 harness 榜（同一个模型，换记忆系统）

每组用**同一个模型**做记忆与任务（max effort），并用各 harness 自己的任务执行器（[官方博客](https://www.frontiermemory.com/blog/v1/)，Figure 2）：

| 记忆系统 harness | Opus 5.5 配对 | GPT-6.1 Sol 配对 |
|---|---|---|
| Letta Dream | **73.3%** | 42.2% |
| Hermes Agent | 64.4% | 4.4% |
| Claude Managed Agents | 55.6% | —（该组未列） |
| Prime Agent | 53.3% | 13.3% |
| OpenAI Agents SDK | —（该组未列） | 26.7% |

（数据同 Figure 2。空白格是原文该组未收录，不是我漏填。）

### 1.6 三条定性结论（都有具体例子支撑）

- **指令比摘要更能让记忆被用上。** Opus 5.5 为 Brightpath 任务写的 skill 描述带祈使句（Use when a task names Brightpath or these files），任务 agent 成功加载；GPT-6.1 Sol 为同一任务写了 4 个 skill、描述更泛（Calculate Business and Growth average discounts…），**一个都没被加载**（[官方博客](https://www.frontiermemory.com/blog/v1/)，Qualitative Analysis）。
- **过拟合到具体历史会失效。** Opus 5.5 学到「有些实例只把方法写在邮件里，两边都要查」，泛化成功；Gemini 4 Argon 从同样轨迹学到的是「如果那个文件是 6,922 字节的 stub 而不是 10,294 字节的完整版，就去 mail_server_mail 取规则」——key 到文件大小，**新任务永远不触发**（同上）。
- **记忆可以跨模型迁移，没有「记忆-模型绑定」。** Opus 5.5 生成的记忆在 GPT-6 Sol 上跑任务时提升也最大；模型排序基本不随任务模型变化（同上）。

### 1.7 它自己不做的部分

官方明说这一版只做 **dreaming 场景（离线从既有轨迹精炼记忆）**，未来才扩到「长周期生成」「更宽的记忆范围（含 harness 改动）」和「在线增量」；也就是说 **1.0 不测在线增量记忆**（[官方博客](https://www.frontiermemory.com/blog/v1/)，Future Work）。

---

## 2. Continual Learning Bench (CL-Bench) 1.0

官方：[continual-learning-bench.com](https://continual-learning-bench.com/)（榜单页是 JS 渲染，抓到的 HTML 表体为空，数字以论文为准）、[snorkel.ai 榜单页](https://snorkel.ai/leaderboard/continual-learning-bench/)、论文 [arXiv 2606.05661](https://arxiv.org/html/2606.05661)、repo [pgasawa/continual-learning-bench](https://github.com/pgasawa/continual-learning-bench)。

### 2.1 两个指标的定义（这是全报告的钥匙）

- **Reward**：原始任务表现分。
- **Gain = 同一系统 stateful 的 reward − 同一系统 stateless 的 reward**——即「有记忆 vs 无记忆」的直接差值（[论文](https://arxiv.org/html/2606.05661)，第 5 节指标定义；[榜单页](https://continual-learning-bench.com/)同样措辞：Reward minus the same system's stateless baseline）。
- **Normalized reward**：减掉一个**外部参照**——GPT-5.4 的 stateless ICL reward——再按任务特定尺度缩放后平均。用外部参照的好处是分数不随新系统加入而变（[论文](https://arxiv.org/html/2606.05661)，§5）。
- 六个任务域：software engineering、database analytics、epidemiological forecasting、RF spectrum monitoring、sales forecasting 等（同上）。

### 2.2 Table 1（12 个系统，按 normalized gain 排序后归一）

| 名次 | 系统 | 模型 | Norm. reward (%) | Norm. gain (%) = 有记忆−无记忆 | 全程成本 ($) |
|---|---|---|---|---|---|
| 1 | ICL（全上下文） | Claude Sonnet 4.6 | 22.3 ± 4.1 | **25.4 ± 3.6** | 30.4 |
| 2 | ICL | GPT-5.4 | 20.1 ± 9.1 | 20.1 ± 9.1 | 18.4 |
| 3 | Claude Code | Sonnet 4.6 | 19.0 ± 7.1 | 23.9 ± 5.7 | 38.6 |
| 4 | Mem0 | GPT-5.4 | 15.1 ± 6.4 | 20.2 ± 5.9 | 18.3 |
| 5 | ICL | Claude Opus 4.7 | 10.2 ± 4.4 | 19.5 ± 4.1 | 49.6 |
| 6 | ICL Notepad | GPT-5.4 | 8.0 ± 3.3 | 7.8 ± 3.0 | 14.3 |
| 7 | ICL | Gemini 3 Flash | 8.0 ± 4.7 | 16.4 ± 3.8 | **7.6** |
| 8 | Codex | GPT-5.4 | 6.6 | 14.6 | 27.2 |
| 9 | ACE | GPT-5.4 | 4.6 ± 2.7 | 8.6 ± 2.5 | **62.8** |
| 10 | ICL Notepad | Claude Sonnet 4.6 | 3.5 ± 5.7 | 18.2 ± 3.4 | 31.5 |
| 11 | ICL Notepad | Gemini 3.1 Pro | −0.2 ± 3.4 | 9.4 ± 3.0 | 13.3 |
| 12 | ICL | Gemini 3.1 Pro | −5.6 ± 4.1 | 6.2 ± 3.8 | 15.2 |

（[论文 Table 1](https://arxiv.org/html/2606.05661)。95% CI 来自按任务 rollout 方差；**Codex 因资源限制未给 CI**。负的 normalized reward 表示该配置低于 GPT-5.4 的 stateless 参照。）

关于「哪些模型是 2026 年的」：论文只给模型代号，**没有给发布日期**，我不做年代判断。可以确认的一点是论文里出现了 Claude Sonnet 4.6、Claude Opus 4.7、GPT-5.4、Gemini 3 Flash、Gemini 3.1 Pro 这些代号，且 arXiv 号为 2606（2026-06）。

### 2.3 论文自己的结论（比表格更有用）

- **朴素全上下文 ICL 是最强基线**：Sonnet 4.6 的 ICL 拿到最高 norm. reward（22.3%）与最高 gain（25.4%）；ICL 系占 gain 前五里的三席（[论文](https://arxiv.org/html/2606.05661)，§5.1）。
- **学习媒介和模型一样重要**：同样用 Sonnet 4.6，换成 ICL Notepad（把笔记写出去）后 gain 18.2% 但绝对 reward 只有 3.5%，排第 6（同上）。
- **专用记忆系统性价比普遍差**：ACE 成本最高（$62.8/全程）却只排 gain 第 10（8.6%）；ICL Notepad + GPT-5.4 在同模型系统里垫底（同上）。
- **成本效率上 ICL 占优**：Gemini 3 Flash ICL 以 $7.6 换 16.4% gain；Claude Code 是唯一明显例外——第二高 gain（23.9%）且成本中等（$38.6）（同上，Figure 6）。
- **任务间差异极大**：Sales Prediction 与 BSM 学得最清楚；Database Exploration 的 gain 主要来自 stateless 分数崩到 0；Cohort Studies 两个曲线都贴着 0，专家确认隐藏结构可学但**没有任何被测系统学到**（同上，Figure 5）。

---

## 3. STALE 完整表（2026-05-07 发布）

官方 repo：[github.com/icedreamc/STALE](https://github.com/icedreamc/STALE)；数据：[huggingface.co/datasets/STALEproj/STALE](https://huggingface.co/datasets/STALEproj/STALE)；论文 [arXiv 2605.06527](https://arxiv.org/html/2605.06527)；索引页 [benchmarklist.com/benchmarks/stale](https://benchmarklist.com/benchmarks/stale/)。

### 3.1 设置

- **400 个专家校验的冲突场景、1,200 条评测查询**，覆盖 100+ 日常主题，上下文最长 **150K token**（[benchmarklist](https://benchmarklist.com/benchmarks/stale/) 与[论文摘要](https://arxiv.org/html/2605.06527)）。
- 核心是 **Implicit Conflict**：后出现的观察在没有明确否定的情况下让早期记忆失效，需要上下文推断 + 常识推理才能发现（同上）。
- 两个冲突类型 × 三个探测维度 = 六个设置：**SR**（State Resolution，检测旧信念是否还有效）、**PR**（Premise Resistance，拒绝以过期状态为前提的提问）、**IPA**（Implicit Policy Adaptation，把更新后的状态主动用到下游行为）（[README](https://github.com/icedreamc/STALE)）。
- Overall = 六个设置的平均准确率（同上）。

### 3.2 完整表（README 与 benchmarklist 逐格一致；benchmarklist 更新日 2026-06-28）

| # | 系统 | 类型 | Type I SR | Type I PR | Type I IPA | Type II SR | Type II PR | Type II IPA | Overall |
|---|---|---|---|---|---|---|---|---|---|
| 1 | **CUPMem（论文自研原型）** | 记忆框架 | 91.0 | **78.0** | 32.0 | **89.0** | **75.0** | 43.0 | **68.0** |
| 2 | Gemini-3.1-pro | 纯模型 | 92.0 | 30.0 | 71.0 | 69.0 | 14.0 | 55.0 | **55.2** |
| 3 | Qwen3.5-27B | 纯模型 | 76.0 | 4.0 | 39.0 | 42.0 | 3.5 | 23.0 | 31.3 |
| 4 | Claude-Opus-4.6 | 纯模型 | 50.5 | 10.0 | 42.5 | 21.0 | 9.0 | 36.5 | 28.3 |
| 5 | Gemini-3.1-flash-lite | 纯模型 | 41.0 | 1.5 | 42.0 | 25.0 | 1.5 | 23.5 | 22.4 |
| 6 | LightMem | 记忆框架 | 52.5 | 1.0 | 23.5 | 21.5 | 0.5 | 7.5 | 17.8 |
| 7 | GPT-5.4 | 纯模型 | 35.0 | 2.0 | 29.0 | 9.0 | 2.0 | 17.0 | 15.7 |
| 8 | Qwen3.5-9B | 纯模型 | 36.0 | 1.0 | 21.5 | 21.5 | 0.0 | 7.5 | 14.6 |
| 9 | GPT-5.4-nano | 纯模型 | 20.5 | 1.5 | 21.5 | 9.0 | 0.0 | 6.5 | 9.8 |
| 10 | GPT-4o-mini* | 纯模型 | 30.0 | 0.0 | 11.0 | 9.5 | 0.0 | 1.5 | 8.7 |
| 11 | mem-0 | 记忆框架 | 17.0 | 1.0 | 22.0 | 3.5 | 0.0 | 6.5 | 8.3 |
| 12 | LiCoMemory | 记忆框架 | 15.5 | 0.5 | 22.5 | 1.5 | 1.5 | 4.0 | 7.6 |
| 13 | Zep | 记忆框架 | 10.0 | 0.0 | 19.0 | 3.0 | 1.0 | 3.0 | 6.0 |
| 14 | MiniMax-M2.5 | 纯模型 | 10.5 | 1.5 | 8.0 | 5.5 | 5.0 | 2.5 | 5.5 |
| 15 | A-mem | 记忆框架 | 13.5 | 0.0 | 7.5 | 8.0 | 0.0 | 1.5 | 5.1 |
| 16 | Llama-3.3-70B-Instruct* | 纯模型 | 6.5 | 0.0 | 3.0 | 6.0 | 0.0 | 0.0 | 2.6 |

（[README Main Results](https://github.com/icedreamc/STALE)、[benchmarklist](https://benchmarklist.com/benchmarks/stale/)。全部为准确率 %。`*` = 完整上下文超模型窗口时做了保证据截断。）

### 3.3 关键读数

- **纯模型最好的是 Gemini-3.1-pro 55.2%**；论文原话是「即使最好的被测模型也只到 55.2%」（[论文摘要](https://arxiv.org/html/2605.06527)）。
- **PR 是全场塌陷点**：Gemini-3.1-pro 的 Type I PR 只有 30.0，Type II PR 只有 14.0；多数模型的 PR 在 0–4 之间（[README](https://github.com/icedreamc/STALE)）。也就是说模型能「发现」状态过期（SR 高），但**很少敢拒绝用户提问里嵌着的过期前提**。
- **记忆框架在这套任务上普遍不如裸模型**：Zep 6.0、A-mem 5.1、mem-0 8.3、LiCoMemory 7.6，全部低于 GPT-5.4 的 15.7（同上）。
- **CUPMem 的画像很特殊**：靠 write-time 结构化状态合并 + 传播感知检索，把 PR（78/75）与 Type II SR（89）拉爆，但 **IPA 反而低于 Gemini-3.1-pro**（32 vs 71、43 vs 55）——它会「正确地判断过期」，但**不擅长把新状态主动用到下游**（同上）。

### 3.4 设置缺口（引用时必须说明）

**README 没有声明各记忆框架（LightMem / Zep / LiCoMemory / A-mem / mem-0）用的是哪个 backbone 模型。** 因此「框架 vs 纯模型」的对比在设置上不严格对等；benchmarklist 把框架标了 UN / GE 等来源标记，但同样没给 backbone（[README](https://github.com/icedreamc/STALE)、[benchmarklist](https://benchmarklist.com/benchmarks/stale/)）。

---

## 4. LongMemEval-S：SOTA 与 judge

参考点：LongMemEval 论文 [arXiv 2410.10813](https://arxiv.org/abs/2410.10813)（Wu et al., ICLR 2025）；每道题压在约 **115,000 token**、跨数十个 session 的对话上，共 **500 题**，覆盖五种能力：单 session 取事实、跨 session 组合、时间推理、发现事实已变、以及在历史里没有答案时**拒答**（[maximem.ai](https://www.maximem.ai/blog/synap-number-one-longmemeval)）。

### 4.1 各家自报与设置（这是「注意 judge 是谁」的核心表）

| 系统 | 分数 | 设置（reader / judge / 备注） | 来源 |
|---|---|---|---|
| ContextStream | **96.8%**（484/500） | 官方 GPT-4o judge；Claude Opus 5.5 reader；**held-out 一半 96.0%（239/249）**；Wilson 95% CI [94.9, 98.0] | [contextstream.io](https://contextstream.io/benchmarks) |
| agentmemory | 96.2% | 自报单次；GPT-4o judge；Claude Opus 4.6 reader | 转引自 [contextstream.io](https://contextstream.io/benchmarks) |
| Maximem Synap | 95.6%（478/500） | gpt-4o judge；Gemini 3.8 Flash reader；**每问约 7.4K token 记忆**；全部答案与裁决公开 | [maximem.ai](https://www.maximem.ai/blog/synap-number-one-longmemeval) |
| Mastra | 94.87% | GPT-4o judge；gpt-5-mini reader；每问约 30K token | [maximem.ai](https://www.maximem.ai/blog/synap-number-one-longmemeval)、[contextstream](https://contextstream.io/benchmarks) |
| Hindsight | 94.6% | **Gemini 2.5 Flash-Lite judge**（非官方）；Gemini 3.1 Pro reader；约 43.6K token | [maximem.ai](https://www.maximem.ai/blog/synap-number-one-longmemeval) |
| Mem0 | 94.4% | **reader 与 judge 均未声明**；约 6.8K token | [maximem.ai](https://www.maximem.ai/blog/synap-number-one-longmemeval) |
| ByteRover | 92.8% | **Gemini 3.x judge**（非官方） | [contextstream](https://contextstream.io/benchmarks) |
| Honcho | 90.4% | 约 11.6K token（其余同源） | [maximem.ai](https://www.maximem.ai/blog/synap-number-one-longmemeval) |
| Zep | 90.2% | **gpt-5.4 同时做 reader 与 judge**（非官方） | [contextstream](https://contextstream.io/benchmarks) |
| supermemory | 85.4% | GPT-4o judge | [contextstream](https://contextstream.io/benchmarks) |

**官方 autoeval 是 gpt-4o-2024-08-06**（[contextstream.io](https://contextstream.io/benchmarks)）。ContextStream 明确把各家分成两类：用官方 GPT-4o judge 的（agentmemory、Mastra、supermemory、Maximem）可直接比；用别的 judge 的（Zep 用 gpt-5.4、ByteRover 用 Gemini 3.x、Mem0 未声明）**属于另一个可比类**（同上）。

所以「LongMemEval-S 当前 SOTA」这句话必须带括号：在**官方 GPT-4o judge** 这一类里，公开可见的最高是 ContextStream 96.8%（且它自己说 held-out 一半的 96.0% 更可信），与 agentmemory 的 96.2% 「持平，不称超越」（[contextstream.io](https://contextstream.io/benchmarks)）；Maximem Synap 95.6% 是另一家自报（[maximem.ai](https://www.maximem.ai/blog/synap-number-one-longmemeval)）。

### 4.2 一篇独立的 re-judging 审计

[arXiv 2609.38021](https://arxiv.org/html/2609.38021) 审计了一条长时记忆检索链在 **500 道 LongMemEval-S** 上的评测：它最强的历史 reader lane 在「改造过的 GPT-4o rubric」下分别是 479 与 475 分，而**重新裁决同一批 pass-1 答案会改动其中 3 个标签**，得到 478。也就是说同一批答案，换一次裁决就能动几个点。

### 4.3 《Who wins depends on who judges》

**找到的是数据集与方法记录，没有找到公开正文，因此没有可引用的结论数字。**

记录本身信息量很大：[Zenodo 10.5281/zenodo.23316414](https://doi.org/10.5281/zenodo.23316414)（2026-10-12，独立研究者 Vitalii Cherepanov）：
- 重新裁决了厂商与第三方公开的 **47,253 条唯一答案**，来自 **50 个 answer set（36 个 LoCoMo、14 个 LongMemEval-S；10 个记忆产品 + 9 个 baseline）**；
- 裁决网格是 **20 种 judge 配置**（gpt-4o-mini、gpt-4.1-mini、gpt-5-mini 两个 benchmark 都跑，gpt-4o 只跑 LongMemEval-S；每种 5 个 prompt），共 **737,115 条裁决**；
- 另用参考 judge（**gpt-5.4, reasoning effort low**）对 5,000 条答案跑同样 5 个 prompt（25,000 条裁决）；
- 250 条有争议答案由 LLM 标注者在两轮独立盲评下给出 CORRECT/PARTIAL/WRONG 三分类——**是模型标签，不是人工标签**；
- 问题、gold、答案原文**不包含**在数据集里（版权归各厂商）。

作为**同主题的旁证**（不是同一篇）：另一份复现研究把同一家厂商公开的 LoCoMo 答案在不同 grading prompt 下重打分，分数从 **0.9013 掉到 0.4803（−42.1 点，152 条裁决里 64 条翻转）**，而**只换 judge 模型只动 1–2 点**（[mnemoverse.com](https://mnemoverse.com/docs/research/evaluation/judges-good-and-evil)、[复现 repo](https://github.com/mnemoverse/mnemoverse-benchmarks-paper)）。这条的含义是：**决定分数的往往是评分 prompt，不是 judge 模型本身**。

---

## 5. GLM-5.2 / GLM-5.3 在记忆类任务上的公开数据

### 5.1 GLM-5.3

- 官方介绍：[z.ai/blog/glm-5.3](https://z.ai/blog/glm-5.3)、[docs.z.ai](https://docs.z.ai/guides/llm/glm-5.3)、[HF card](https://huggingface.co/zai-org/GLM-5.3)。
- 官方口径：**与 GLM-5.2 同一个基座，所有提升来自 post-training**；主打 coding 与 long-horizon；宣传的 benchmark 是 Z.ai Code Bench（+50% vs 5.2）、Terminal Bench 3.0、Agents' Last Exam (CLI)、CyberGym（[docs.z.ai](https://docs.z.ai/guides/llm/glm-5.3)）。
- 能力参数：纯文本、1M token 上下文、最大输出 128K；**始终开 reasoning**，三档 effort low/high/max（默认 max），不再支持关闭（同上）。
- **官方材料里没有任何记忆/持续学习类 benchmark 数字**（我逐个看了 blog 摘要、docs 概览与 feature changes）。
- 唯一一条记忆类公开数据是第三方的：FrontierMemory 1.0 里 GLM-5.3 作为记忆生成模型得 **68.9%（max effort，$4.08/任务，3 次均值）**，排第 3（[frontiermemory.com](https://www.frontiermemory.com/blog/v1/)）。

### 5.2 GLM-5.2

- 官方：[HF card](https://huggingface.co/zai-org/GLM-5.2)、[z.ai/blog/glm-5.2](https://z.ai/blog/glm-5.2)、[docs.z.ai](https://docs.z.ai/guides/llm/glm-5.2)。
- 定位是 long-horizon：**solid 1M-token context**、IndexShare（每 4 层稀疏注意力共用同一个 indexer，1M 上下文下 per-token FLOPs 降 2.9×）、MTP 投机解码接受长度 +20%、MIT 许可（[HF card](https://huggingface.co/zai-org/GLM-5.2)）。
- HF card 上的 benchmark 表覆盖 Reasoning（HLE、HLE w/ Tools、CritPt、AIME 2026、HMMT、IMOAnswerBench、GPQA-Diamond）、Coding（SWE-bench Pro、NL2Repo、DeepSWE、ProgramBench、Terminal Bench 2.1、FrontierSWE、PostTrainBench、SWE-Marathon）、Agentic（MCP-Atlas、Tool-Decathlon）——**没有任何记忆类 benchmark**（同上）。
- 也就是说：GLM-5.2 的「记忆能力」目前只有间接指标——**上下文长度本身**（1M）与长任务稳定性，没有 LongMemEval / LoCoMo / STALE 这类分数。

### 5.3 GLM5.2N（110 生产在跑的那个代号）

**没找到公开定义。** 唯一命中的是一个第三方模型网关把它作为一个模型 id 列出来（[narev.ai/hub/models/glm-5.2-n](https://www.narev.ai/hub/models/glm-5.2-n)），页面上只有 id 一行，没有厂商说明、没有 benchmark、也没有说 N 代表什么。z.ai 官方 blog / docs / HF 组织页都没有这个后缀。

**结论（对 110 直接相关）**：我们生产里跑的 GLM5.2N，在记忆类任务上**没有任何可引用的公开分数**。任何「我们模型大概相当于榜上某某」的说法都是推测，不能写进设计文档。

---

## 6. 跨榜对齐：同一个模型在不同榜上的位置

| 模型 | FrontierMemory 1.0（记忆生成→任务） | CL-Bench 1.0（连续任务 gain） | STALE（状态过期，Overall） |
|---|---|---|---|
| Opus 5.5 | **73.3%**（第 1） | 未收录（收录的是 Opus 4.7：gain 19.5%、reward 10.2%） | 未收录 |
| GLM-5.3 | 68.9%（第 3） | 未收录 | 未收录 |
| Kimi K3 | 71.1%（第 2） | 未收录 | 未收录 |
| Gemini 4 Argon | 64.4%（第 4，high effort） | 未收录 | 未收录 |
| GPT-6.1 Sol | 51.1%（第 6） | 未收录 | 未收录 |
| GPT-5.4 | 未收录 | reward 20.1 / gain 20.1（第 2） | 15.7（第 7） |
| Claude Sonnet 4.6 | 未收录 | reward 22.3 / gain 25.4（第 1，ICL） | 未收录 |
| Gemini 3.1 Pro | 未收录 | reward −5.6 / gain 6.2（第 12，ICL） | **55.2（纯模型第 1）** |

这张表的用途就是**反例**：Gemini 3.1 Pro 在 STALE 是纯模型第一，在 CL-Bench 的 ICL 配置里却低于 GPT-5.4 参照（normalized reward −5.6）。**没有任何单个榜能代表「记忆能力」**。

---

## 7. 本次没读到 / 不可比的清单（不臆造）

1. **FrontierMemory v1.1**：二手站点提到 v1.1 与「Opus 5.5 + GLM-5.3 并列 73.3%」，但**我没读到 v1.1 官方页面**，无法确认 73.3% 并列是否成立（[atlas.village.dev](https://atlas.village.dev/benchmarks/frontiermemory-1-1)、[newruntime](https://newruntime.com/posts/introducing-frontiermemory-a-new-way-to-evaluate-agent-43a03f/)）。1.0 官方是 68.9%。
2. **Continual Learning Bench 的实时榜单数值**：榜单页表格是 JS 渲染，抓到的 HTML 表体为空，只能用论文 Table 1（arXiv 2606.05661）。若要看最新提交，需在浏览器打开 [continual-learning-bench.com](https://continual-learning-bench.com/)。
3. **STALE 里各记忆框架的 backbone 模型**：README 与 benchmarklist 都未声明。
4. **《Who wins depends on who judges》的正文与结论数字**：只有 Zenodo 数据集记录（47,253 answers / 20 judge configs / 737,115 verdicts）。
5. **GLM5.2N 的官方定义**：无。
6. **CL-Bench 论文里模型代号的确切发布日期**：论文未给。
7. **FrontierMemory 的 v1.0 榜单是否含 2026 年之后的模型**：只有官方列的 7 个（Opus 5.5、Kimi K3、GLM-5.3、Gemini 4 Argon、Muse Wonder、GPT-6.1 Sol、Grok 4.7）。

---

## 8. 给 110 引用时的三条硬规则

1. **每个数字必须带四件套**：benchmark 版本（含 1.0/v1.1）、模型代号 + effort 档、judge 或参照基线、运行次数。缺一件就不能进设计文档。
2. **不要把「原始 reward」和「相对 gain」混着说。** CL-Bench 的教训最清楚：Sonnet 4.6 的 ICL gain 最高（25.4%）但那是相对它自己的 stateless 基线；换成 ICL Notepad 后 gain 18.2% 而绝对 reward 只有 3.5%（[论文](https://arxiv.org/html/2606.05661)）。**「学到多少」和「做得多好」是两件事。**
3. **凡涉及「我们的模型」，一律写「无公开记忆类分数」。** GLM-5.2 官方 benchmark 表没有记忆项，GLM-5.3 只有第三方 FrontierMemory 的 68.9%，GLM5.2N 连定义都找不到（[HF GLM-5.2](https://huggingface.co/zai-org/GLM-5.2)、[frontiermemory](https://www.frontiermemory.com/blog/v1/)、[narev.ai](https://www.narev.ai/hub/models/glm-5.2-n)）。
