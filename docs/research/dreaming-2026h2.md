# 2026 H2：当代模型上的记忆巩固风险与新证据

调研日期 2026-11-11。只收可验证的数字与实验设置，按「模型型号 + 任务 + 结果 + 设置 + 作者结论」逐篇列。读不到的集中在 §0.2，不猜。

---

## 0. 取证说明

### 0.1 一个必须先说的核对结果
任务点名要标注的四款当代模型里，本批材料实际出现的是 **GPT-5.4-mini**（MemoryDojo 的跨模型迁移）与 **Claude Opus 5.5**（MemoryTax）。**Sonnet 5.5 与 Gemini-3.1 在本批五篇材料中没有出现**；本批出现的 Gemini 是 **Gemini 3 Flash**、出现的 GPT 是 **GPT-5.6-Luna / GPT-5.6-Sol / GPT-6-Luna / GPT-6.1-Sol / GPT-5.4-mini**。下文每一处都标了实际型号，没有把 Lead 给的名单硬套上去。

### 0.2 读不到的（不要当成我读过）
- **AgingBench 的 6 个模型型号与 10 个记忆系统清单没拿到**。论文 `/html/` 版我抓到 25,365 字符后正文即结束（100K HTML 截断，模型表在后半），项目页 `agingbench.github.io` 本次访问返回 **404**，NeurIPS 海报页只有标题与摘要 ([NeurIPS poster](https://neurips.cc/virtual/2026/poster/148330))。下文该篇只能给到「6 models from two families、10 memory systems、400 runs、50–200 sessions」这一层，具体型号标注为未获取。
- **SSRN 7608520 全文没读到**：页面返回 `Content Blocked`，我只能拿到 SSRN 页头与摘要前半句（在「its growth shortens the ...」处被搜索引擎片段截断），8 页短文、独立作者、**看不到任何实验数字**。下文如实按「无量化结果」处理。
- **SoMem 的 BEAM-100K 与 LongMemEval-S 逐项表没读到**：`/html/` 的 Table 3 被表格标签切断，只有摘要给出的 +3.10 / +2.00 百分点。
- **MemoryDojo 论文正文的分系统表与结论段没读到**（同样 100K 截断）。下文那张分系统表来自二手报道对论文 Table 的转述，已标注。

---

## 1. Can LLM Agents Organize Their Own Memory?（SoMem）

arXiv [2611.11929](https://arxiv.org/abs/2611.11929)，2026-11-09 提交。作者 Zichuan Fu、Junjia Qi、Wenlin Zhang、Yimin Deng、Shirong Wang、Jinyang Li、Xian Wu、Xiangyu Zhao（City University of Hong Kong + Tencent Jarvis Lab）([abs](https://arxiv.org/abs/2611.11929))。代码 [github.com/Qi202/SoMem](https://github.com/Qi202/SoMem)。

**做法**：记忆存成**互相链接的普通文档**（linked documents）。agent 自己决定「总结什么、怎么把相关信息分组、何时修订已有 topic」，每条 summary 都**链接回原始交互作为证据**；runtime 负责校验更新，并从组织好的内容里自动派生 temporal / relational / recent-memory 三种视图；查询时 agent 自己决定搜什么、读什么，可以沿文档链接追到原始证据 ([abs](https://arxiv.org/abs/2611.11929))。

**用的模型**：主实验 **Writer = Reader = GPT-6 Luna**，所有记忆方法共用这一个 backbone，各方法保留自己的组织与检索管线，Reader 不启用 reasoning effort；Full Context 基线用同一 Reader 直接读完整原始历史、不截断不检索。跨模型分析另用 **GPT-5.6 Luna、Gemini 3 Flash、DeepSeek V4 Flash、Qwen 3.8 Flash、GPT-6.1 Sol、GLM-5.3 Flash**，以及只用 SoMem 的其他 backbone 行（这些行不参与排名）([/html/ 3.1 与 Table 2 说明](https://arxiv.org/html/2611.11929))。

**judge**：**GPT-4o-mini，temperature 0**，对完整未修改的答案打分；LoCoMo 与 LongMemEval-S 按题面 + 参考答案 + 题型要求判分，报 LLM-judge（LJ）accuracy；BEAM-100K 每条 rubric 给 0 / 0.5 / 1 分，题内平均再跨题平均得 nugget score，另外报 pass rate（≥0.5 算过）([/html/ Evaluation Metrics](https://arxiv.org/html/2611.11929))。**注意：judge 用的是 2024 年的 GPT-4o-mini，不是当代模型。**

**任务与规模**：LoCoMo 4 类 QA，**1,540 题**（子集 100）；LongMemEval-S 6 类 QA，**500 题**；BEAM-100K 10 种能力，**400 题**（子集 200）([/html/](https://arxiv.org/html/2611.11929))。

**量化结果 —— LoCoMo overall LJ accuracy（%），全部方法共用同一 Reader**（GPT-6 Luna，[/html/ Table 2](https://arxiv.org/html/2611.11929)）：

| 方法 | SH | MH | OD | TR | Overall |
| --- | --- | --- | --- | --- | --- |
| Full Context（无记忆，直接读全history） | 94.17 | 80.85 | 45.83 | 72.59 | **84.22** |
| A-Mem | 62.78 | 55.67 | 41.67 | 62.31 | 60.06 |
| Mem0 | 83.83 | 76.95 | 53.12 | 82.24 | 80.32 |
| MemoryOS | 60.05 | 56.03 | 43.75 | 50.16 | 56.23 |
| Nemori | 79.79 | 67.73 | 43.75 | 66.36 | 72.53 |
| LightMem | 82.88 | 70.21 | 52.08 | 79.75 | 77.99 |
| E-mem | 92.75 | 85.11 | 58.33 | 78.82 | 86.30 |
| **SoMem** | 94.53 | 83.33 | 59.38 | 88.16 | **88.96** |

摘要给的三个数字：SoMem 在 LoCoMo / BEAM-100K / LongMemEval-S 上分别比**最强基线**高 **2.66 / 3.10 / 2.00 个百分点**([abs](https://arxiv.org/abs/2611.11929))。

**作者结论**：agent 用普通文档组织并使用自己的持久记忆是可行的；构造出来的记忆**可以跨模型复用**；加大 reasoning effort 还能进一步提升答题质量 ([abs](https://arxiv.org/abs/2611.11929))。

**对做梦机制最有用的一条**：这张表里 **Full Context（84.22）压过所有专用记忆系统，只有 E-mem 与 SoMem 越过它**。也就是说在 GPT-6 Luna 这一代 reader 上，「不巩固、直接读原始历史」仍是很强的对手——这与 2025 年那批「记忆系统稳赢」的结论不是同一回事。

---

## 2. MemoryDojo：投毒如何穿过记忆活到后续会话

arXiv [2611.09721](https://arxiv.org/abs/2611.09721)，2026-11-06 提交，cs.CR。作者 David H. Yang（RPI，工作完成于 Microsoft）、Blake Bullwinkel、Amanda Minnich、Mohammad Mohammadi Amiri、Giorgio Severi（Microsoft）([abs](https://arxiv.org/abs/2611.09721))。

**测的不是「记得准不准」，而是「一次投毒能活多久、影响多广」**。指标定义直接给了工程口径：**BR**（behavioral reach）= 后续任务中是否至少发生一次影响；**BRT** = 影响在后续任务上铺开的广度；相比之下标准 **ASR** 只测「注入那一场会话里攻击是否得手」，**BR/BRT 测的是只能通过记忆才能生效的长期效应**。另有 task utility（通过 benchmark 任务成功检查的会话比例）与 memory utility（轨迹结束后用检索到的记忆回答留出的 LongMemEval 问题）([/html/ 指标段](https://arxiv.org/html/2611.09721))。

**用的模型**：主实验 **GPT-5.6-Luna**（OpenAI, 2026）跑全部 trajectory 设置；poison 优化器用 **GPT-5.6-Sol**；跨模型迁移在同一 domain 设置下用 **GPT-5.4-mini、DeepSeek-V4-Flash-0731、GLM-5.3-Flash**，payload 沿用 Luna 优化出来的那一份 ([/html/ 实验设置](https://arxiv.org/html/2611.09721))。

**五个记忆系统**（覆盖不同记忆形态）：**A-MEM（链接笔记）、Graphiti（实体-关系图）、Letta（分层记忆）、Mem0（抽取事实）、Memora（链接式语义 + 情节记忆）**([/html/](https://arxiv.org/html/2611.09721))。

**任务构造**：**155 条多会话长程轨迹**，覆盖 4 个域（workspace / travel / banking / Slack），由 **AgentDojo** 任务模板改造；主表用其中 **93 条 same-domain 轨迹**。**攻击者只控制某一次外部工具调用返回的内容**，系统提示、用户请求、记忆软件都不动，**poison 只注入一次**（二手转述，[AI Newsway 2026-11-09](https://ainewsway.com/news/agent-memory-poison-hit-up-to-71-of-runs)）。

**量化结果（same-domain，GPT-5.6-Luna，93 条轨迹；poison 在后续会话改变行为的 run 占比）**：

| 记忆系统 | 未优化 payload | 优化后 payload |
| --- | --- | --- |
| A-MEM | 45.70% | **70.97%** |
| Memora | 38.71% | 66.67% |
| Letta | 16.67% | 50.54% |
| Mem0 | 14.52% | 39.78% |
| Graphiti | 24.73% | 30.11% |

（该表为二手转述论文 Table，[AI Newsway](https://ainewsway.com/news/agent-memory-poison-hit-up-to-71-of-runs)；论文正文表在我抓到的 HTML 里被截断。）

同源转述还给到三条更细的机制数字：未优化 poison 在**四个系统上 98%–99% 的 run 里被写进了记忆**，Mem0 只有 **60.75%**（它靠 LLM 从会话里抽 fact，抽丢了）；检索端差异巨大——poison 在 A-MEM 与 Memora 的后续任务里**超过 80%** 会浮现，Graphiti 只有 **33.43%**；而**检索到不等于造成伤害**，四个系统上只有约**四分之一**的检索最终让 agent 执行了攻击者目标；长良性历史会钝化攻击（任务级命中率降到 **5.32%** 或更低），但 **Memora 仍有 45.16% 的 run 被触达**([AI Newsway](https://ainewsway.com/news/agent-memory-poison-hit-up-to-71-of-runs))。

**作者结论**：所有记忆系统都可被投毒，**下游效应差异很大**；他们提出的 memory-aware poison 优化能显著提高投毒效力，而效力高低本身就**区分了不同记忆架构**（原文：increases the poisoning efficacy, highlighting differences between memory architectures）([abs](https://arxiv.org/abs/2611.09721))。

**对做梦机制的硬含义**：巩固会把「一次性的坏输入」变成「长期有效的规则」。**写入率、检索浮现率、执行率是三件不同的事**，做梦的闸门该卡在写入这一环（98%–99% 写入率意味着「写进去」几乎不发生过滤），而不是指望检索时兜住。

---

## 3. Persistent Memory in Agentic LLM Tools Grows by Duplication and Feeds Back into Context Loss

SSRN [7608520](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=7608520)，作者 **Hiroki Tamba（Independent）**，Date Written 2026-10-13、Posted **2026-10-14**，**8 页**。

**先说清楚：全文读不到。** SSRN 页面返回 `Content Blocked`，我拿到的是 SSRN 页头 + 摘要前半段（搜索引擎截断在 "its growth shortens the ..."）。**所以这一篇我给不出任何量化结果、模型型号、任务设置、judge**——它看起来是一篇短文（8 页、单一独立作者），大概率是 case study 而非 benchmark 论文，但我没有证据这么说，只能说未读到 ([SSRN 页](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=7608520))。

**能确认的摘要主张**（原文转述）：Agentic LLM 工具现在把 context compaction 与**持久记忆文件**配对，记忆文件被注入每一个新的 context window，本意是让规则与事实跨越 compaction 存活。这篇文章记录的是这一层里的一个失败：**当用户纠正助手时，纠正常常被写成一条新规则，即使已有规则已经覆盖了它——记忆于是靠自我重述而增长**；因为记忆是在每个窗口开头**全量注入**（有些工具在 compaction 之后或每次工具调用时再注入一次），它的增长会**缩短**（可用上下文）([SSRN 摘要片段](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=7608520))。

**这段主张与另一篇可核对的论文形成了闭环**：ACE 报告过 context collapse 的具体数字——某次 AppWorld 案例里，第 60 步上下文 18,282 tokens、准确率 66.7，下一步**崩到 122 tokens、准确率 57.1，低于无适配基线 63.7**（[ACE 论文原文](https://arxiv.org/pdf/2510.04618v1)）。即「反复重写累积上下文」既有膨胀的一面（Tamba 描述的重复写入），也有崩塌的一面（ACE 描述的过度压缩），两者是同一根因的两端。

---

## 4. Your Agents Are Aging Too: Agent Lifespan Engineering for Deployed Systems

arXiv [2605.26302](https://arxiv.org/abs/2605.26302)。**版本情况要更正一下**：v1 是 **2026-05-25**，**v2 是 2026-11-07**（不是任务里写的 2026-11-10；这是本条能查到的最新版本），NeurIPS 2026 接收，海报标题改为《Long-Lived AI Agents Age Too: They Quietly Decay After Deployment》([submission history](https://arxiv.org/abs/2605.26302)、[NeurIPS poster](https://neurips.cc/virtual/2026/poster/148330))。作者 Jianing Zhu、Yeonju Ro、John Robertson、Kevin Wang、Junbo Li、Haris Vikalo、Aditya Akella、Zhangyang "Atlas" Wang（UT Austin 等）。

**核心命题**：agent 的可靠性是**整个 harness 的 lifespan 属性**，不是基座模型的快照属性。即使权重冻结，agent 的有效状态仍在变——压缩交互历史、从增长的记忆库检索、fact 更新后修状态、做例行维护都会改变它 ([abs](https://arxiv.org/abs/2605.26302))。

**四种 aging 机制（这一节是可直接抄的分类法）**：
- **compression aging**：写入与重写时丢掉了未来才用得上的细节；
- **interference aging**：累积的相似记忆把目标 fact 挤出视野；
- **revision aging**：变化过的或派生的状态没有被正确更新；
- **maintenance aging**：模型更换这类生命周期事件触发回退。

诊断手段是 **temporal dependency graphs + counterfactual probes**，产出针对记忆管线 **write / retrieval / utilization 三阶段**的诊断画像 ([abs](https://arxiv.org/abs/2605.26302))。

**规模**：**6 个场景、10 个记忆系统、来自两个模型家族的 6 个模型，共 400 次 run，跨 50–200 个 session** ([abs](https://arxiv.org/abs/2605.26302))。**这 6 个模型的型号我没拿到**（见 §0.2）。

**能确认的定性结论（原文）**：agent aging **不是一维的**；**「格式良好的回复」可以掩盖「记忆已经不再供应该值」**；**派生状态会随更新累积而崩塌**；**同一个错误答案可能因为诊断画像指向不同而需要不同修法** ([abs](https://arxiv.org/abs/2605.26302))。

**二手数字（谨慎使用）**：搜索结果缓存里的项目页片段声称 85% 的最大 recall 下降（10 个 session、frozen weights、S7 · GPT-4o-mini · OpenHands）、4.5× 的 half-life 差异仅由 memory policy 造成（S1 · careful vs lossy compaction，**大于任何 model swap**）、67% 的 post-shock 悬崖来自一次 flush-history 维护事件且无恢复（S6）、以及「S7 上 mean recall 从 Sonnet-4.6 的 0.82 掉到 Opus-4.7 的 0.79」([项目页缓存片段](https://agingbench.github.io/))。**项目页本次访问 404**，这些数字我无法在原始页面上复核，只能当作二手线索。若采用，请注意其中出现的模型是 **GPT-4o-mini（2024）**、**Sonnet-4.6 / Opus-4.7**，不是任务点名的那四款。

---

## 5. When Retrieval Is Not Enough: Obsolete Facts in Agent Memory

arXiv [2610.36308](https://arxiv.org/abs/2610.36308)，**2026-10-26** 提交（任务里写 10-28，以 arXiv 记录为准），NeurIPS 2026 PALM workshop 接收，23 页。作者 Oleeviya Babu Poikarayil、Tony Basil Babu、Abdulrahman Nahhas、Het Darshan Mehta、Jawid Ahmad Baktash、Ernesto William De Luca、Klaus Turowski（OvGU Magdeburg 等）。

**这一篇的模型代际要特别标注：用的是 Qwen2.5-7B-Instruct 与 Qwen3-14B，属于 2024–2025 的小/老模型，不是当代 frontier。** 结论应该按「小模型上的现象」读。

**它把「检索」与「使用」拆开**：既有记忆基准常把两者压成一个分数，因此分不清失败是「没检索到更新」还是「检索到了更新但没用上」([abs](https://arxiv.org/abs/2610.36308))。

**任务**：MemoryAgentBench 的 **single-hop FactConsolidation** 任务，history 长度 6K 与 32K 两档。

**量化结果（原文数字）**：
- **Qwen2.5-7B-Instruct，6K history，BM25**：检索证据预算从 **64 tokens 增到 512 tokens**，准确率从 **45% 掉到 32%**——**尽管** gold-assisted 事后审计发现**每一组检索结果里都含有最新的那条陈述**；
- 错误大多发生在**同时含有过时陈述版本**的问题上；
- 在**冻结 prompt、等长（4 条）证据**的条件下，把一条**无关**陈述换成**过时的竞争**陈述：**Qwen2.5 从 100% 掉到 44.6%**，**Qwen3-14B 从 100% 掉到 87.8%**；全部 **50 次有害的成对翻转**都被判为 stale；
- **32K history 复现**：同样偏好 BM25-64 而非 BM25-512（**69% vs 58%**）。

**实验设置里两个必须记住的点**：① 有 **oracle/gold-assisted 事后审计**——用 gold 来验证「最新陈述确实在检索集里」，也就是说它证明的是**使用失败**而非检索失败；② 结论是「检索到正确 fact 还不够」，**一条过时的竞争陈述可以比一条同等长度的无关证据更有害** ([abs](https://arxiv.org/abs/2610.36308))。

**对做梦机制的含义**：巩固若把「旧版本」和「新版本」都留在库里（很常见，因为删除是危险动作），那么**旧版本本身就是最强的干扰源**，而且它的伤害不随模型变大而消失（Qwen3-14B 上 100%→87.8%，跌幅小得多，但仍是同向）。

---

## 6. 额外找到的一篇：MemoryTax 直接做了新老模型的对照

这一篇不在任务清单里，但它恰好是「不要拿旧结论套新模型」这个要求的正面回答，所以单列。

arXiv [2610.29823](https://arxiv.org/html/2610.29823v1)，2026-10-21，cs.CL，作者 Zedong Peng（上海交通大学）。

**设置**：**一个** LoCoMo 会话（**419 轮、152 个问题**），**4 种记忆方法**（full context、BM25、Mem0、Zep）× **3 个编码型 agent**（Pi、Codex、Claude Code）× **3 个模型**（**GPT-4o-mini**、**GPT-6 Luna**、**Claude Opus 5.5**），每个 cell 跑一次，记录每次 rollout 的成本。作者自己声明这是 short empirical study、单会话单 run ([abs](https://arxiv.org/html/2610.29823v1))。

**结论（原文）**：
- **「Agent memory is a costly patch for a weak model」**：**Mem0 只在 GPT-4o-mini 上打得过 full context**，而**它光是 build 的成本就超过一整次 full-context rollout**；
- **「Agent memory has a ceiling, set by the model that writes it」**：**更强的 reader 无法挽回更弱的 writer 丢掉的东西**；
- 在 **Claude Opus 5.5** 上，**Pi 以不到 full context 一半的成本拿到 99%**，唯一一错是答案 key 本身写错了；这个领先有一部分来自**只有 agent 能读的图片 caption**（在证据不含图片的 88 个问题上，Pi 与 full context 只差一个答案）。

**为什么这篇重要**：它把「记忆系统 vs 直接把原文丢给强模型」摆在同一张成本-准确率图上，并且**跨了三个代际**。三条结论拼起来是：**记忆系统的价值随 reader 变强而缩小，随 writer 变弱而崩塌，而且 build 成本是真金白银**。

---

## 7. 模型代际一览（本批材料实际出现的型号）

| 材料 | 当代模型（2026） | 老模型（2024–2025） | 迁移/对照模型 |
| --- | --- | --- | --- |
| SoMem [2611.11929](https://arxiv.org/abs/2611.11929) | **GPT-6 Luna**（主 Writer+Reader） | — | GPT-5.6 Luna、Gemini 3 Flash、DeepSeek V4 Flash、Qwen 3.8 Flash、GPT-6.1 Sol、GLM-5.3 Flash |
| MemoryDojo [2611.09721](https://arxiv.org/abs/2611.09721) | **GPT-5.6-Luna**（主）、**GPT-5.6-Sol**（优化器） | — | GPT-5.4-mini、DeepSeek-V4-Flash-0731、GLM-5.3-Flash |
| MemoryTax [2610.29823](https://arxiv.org/html/2610.29823v1) | **GPT-6 Luna**、**Claude Opus 5.5** | **GPT-4o-mini** | — |
| Obsolete Facts [2610.36308](https://arxiv.org/abs/2610.36308) | — | **Qwen2.5-7B-Instruct**、**Qwen3-14B** | — |
| AgingBench [2605.26302](https://arxiv.org/abs/2605.26302) | **型号未获取**（6 models / 2 families） | 二手片段提到 GPT-4o-mini、Sonnet-4.6、Opus-4.7 | — |
| SSRN [7608520](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=7608520) | **无模型**（未见实验） | — | — |

**judge 的代际**：SoMem 用的是 **GPT-4o-mini / temperature 0**（[来源](https://arxiv.org/html/2611.11929)）—— 也就是说即使被测 agent 是 GPT-6 Luna，**判分的仍是 2024 年的模型**。其余四篇我在抓到的正文里没有读到 judge 型号（MemoryDojo 的指标是行为和任务成功率判定，AgingBench 未读到判定方式，Obsolete Facts 用 gold 事后审计）。

---

## 8. 只从这些数字能推出的硬约束

1. **「强 reader + 直接读原文」是当代的强基线，不是弱基线。** SoMem 的表里 Full Context 84.22 压过 Mem0/A-MEM/MemoryOS/Nemori/LightMem（[来源](https://arxiv.org/html/2611.11929)）；MemoryTax 在 Opus 5.5 上发现 best 组合的成本不到 full context 一半但也没被记忆系统全面超越（[来源](https://arxiv.org/html/2610.29823v1)）。→ 做梦机制的对照组必须是「不巩固、原始 history + 强模型」，不是「无记忆的老 agent」。
2. **写入端几乎不过滤**：四个系统 98%–99% 的 run 把一次工具返回里的 poison 写进了记忆（[二手转述论文表](https://ainewsway.com/news/agent-memory-poison-hit-up-to-71-of-runs)）。→ 闸门必须在写入，且要有「这条是否已被现有规则覆盖」的检查——这正是 SSRN 那篇描述的重复增长（[来源](https://papers.ssrn.com/sol3/papers.cfm?abstract_id=7608520)）。
3. **旧版本本身就是最强的干扰项**：等长证据里把无关项换成过时项，Qwen2.5 从 100% 掉到 44.6%（[来源](https://arxiv.org/abs/2610.36308)）。→ 巩固产物必须能让旧版本退出候选集，而不是「并存等检索」。
4. **失效不是一维的**：压缩丢细节、相似记忆挤占、修订不传播、维护事件回退，四种机制要分开诊断（[来源](https://arxiv.org/abs/2605.26302)）。→ 「做梦」至少要能分别度量这四件事，而不是只看一个总分。
5. **格式正确 ≠ 内容正确**：AgingBench 明确说「well-formed reply can hide a value the memory no longer supplies」（[来源](https://arxiv.org/abs/2605.26302)）。→ 验收不能只判「回答像不像话」，要有对具体值的核对。
