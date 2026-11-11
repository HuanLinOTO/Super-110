# 「做梦」机制：大厂产品与商业 Agent 平台的公开实现

调研范围：OpenAI ChatGPT Dreaming、Anthropic 的 agent memory 研究与 Claude Code、Letta、Zep/Graphiti、mem0 / cognee / Memobase、Google Gemini、Cursor、GitHub Copilot。
调研时间：2026-11-11。每条事实后附来源；读不到的明确写「读不到」。

一句话结论：**目前唯一有公开实验数据、能反推出完整流水线的「做梦」，是 Anthropic 那篇 2026-11-06 的工程报告**——它给了触发材料（session transcript）、产物形态（memory notes / wiki）、写入门槛（模型自己判显著度，硬编码规则反而变差）、评估方式（CL-Bench、Pokémon、Harvey LAB）和成本量级（128 个 dreaming session、420M token 语料、每问省 20k token）。OpenAI 只给了产品叙事和三个 benchmark 数字，没有流水线细节；Letta 给了架构（主 agent + sleep-time agent 分工）与运维开关；其余产品大多停留在「存储 + 召回」，没有「离线反思」这一层。

---

## 1. OpenAI ChatGPT：Dreaming

### 触发方式

后台进程（background process），不依赖用户显式说「记住」。文章把两代机制讲得很清楚：2024 年 4 月的 saved memories 只在对话进行中、且靠强线索（例如「记住我七月去新加坡」）才写入；2025 年 4 月引入第一版 dreaming，把记忆整理搬到后台，可以跨很多次对话综合出记忆状态（[openai.com/index/chatgpt-memory-dreaming](https://openai.com/index/chatgpt-memory-dreaming/)）。

2026-06-04 起滚动发布的是被称为 Dreaming V3 的版本，先用 Plus/Pro 美国用户，再扩到其它国家与 Free/Go（同上一篇；二手确认见 [PCWorld](https://www.pcworld.com/article/3158111/chatgpt-new-dreaming-feature-makes-it-way-better-at-remembering-you.html)、[Gadgets360](https://www.gadgets360.com/ai/news/chatgpt-memory-upgrade-roll-out-dreaming-architecture-openai-11596420)）。

### 输入材料

chat history（多年跨度的会话历史）。官方措辞是「learn from many conversations and synthesize ChatGPT's memory state」，目标是解决 staleness / correctness / scalability 三个问题（[openai.com/index/chatgpt-memory-dreaming](https://openai.com/index/chatgpt-memory-dreaming/)）。

### 流水线与写入门槛

**没找到公开细节。** 官方文章与所有二手报道都只描述「后台综合」，没有说明分几段、用什么 prompt、如何判定一条记忆该写/该改/该删。二手技术解读里有人说它是「读多年历史、无提示地更新记忆」，同样没有内部步骤（[AI Catchup](https://aicatchup.com/news/chatgpt-dreaming-memory-architecture)、[kingy.ai](https://kingy.ai/news/openai-dreaming-chatgpt-memory-explained/)）。

### 用户可见的写入门槛（产品层）

新增「memory summary」页：用户能看到 ChatGPT 累积下来的记忆摘要，可以改错、删除、也可以指定「以后记住这个主题」。这是产品层唯一的「门槛」——事后人工审阅，而非写入前审批（[PCWorld](https://www.pcworld.com/article/3158111/chatgpt-new-dreaming-feature-makes-it-way-better-at-remembering-you.html)、[Gadgets360](https://www.gadgets360.com/ai/news/chatgpt-memory-upgrade-roll-out-dreaming-architecture-openai-11596420)）。

### 存储形态

**没找到公开细节**（没有说明是摘要文档、条目表还是向量库）。

### 冲突去重与回滚

**没找到公开细节。** 只有产品级的「可编辑摘要 + 可删除条目」。

### 评估方式（这是最有价值的部分）

OpenAI 自报三组内部 benchmark，三个方向都涨：

| 维度 | 旧 | 新 |
|---|---|---|
| factual recall | 67.9% | 82.8% |
| preference adherence | 55.3% | 71.3% |
| time-sensitive memory（时效） | 52.2% | 75.1% |

（[Gadgets360](https://www.gadgets360.com/ai/news/chatgpt-memory-upgrade-roll-out-dreaming-architecture-openai-11596420)）

三个维度分别对应「记得住」「跟得上偏好」「不过期」——这个三分法本身比数字更有参考价值。

### 成本量级

官方称新架构「大幅降低运行 dreaming 所需的计算资源」，但没有给绝对值；只说这能让更多用户用上、并给现有 Plus/Pro 提高记忆容量（[Gadgets360](https://www.gadgets360.com/ai/news/chatgpt-memory-upgrade-roll-out-dreaming-architecture-openai-11596420)、[openai.com/index/chatgpt-memory-dreaming](https://openai.com/index/chatgpt-memory-dreaming/)）。

> 说明：openai.com 原文经 Cloudflare 拦截，直接抓取返回 403；本文引用的是 Exa 抓取到的正文与上述二手报道。

---

## 2. Anthropic：components of agent memory（2026-11-06）

来源：[anthropic.com/research/components-of-agent-memory](https://www.anthropic.com/research/components-of-agent-memory)（直接抓 HTML 全文可读，约 24k 字符正文）。

### 定义边界（很重要，避免把三件事混成一件）

文章把「agent memory」定义为**跨 session 保留、以后能读回来的知识**，并显式排除三类东西：改权重、in-context learning（单次对话内的学习）、compaction（用摘要替换旧 turn 以便继续在上下文里工作）（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。这条边界对工程很重要：**compaction 不是记忆**，它只是让当前会话能继续跑。

### 触发方式：两层

1. **在线打标 / 写笔记**：session 进行中，把显著事件 tag 进 log，或直接写进 memory store（例如一个 memory notes 文件夹）。
2. **离线 dreaming**：拿原始 transcript 回头审自己的笔记，纠错、生成新表征、决定哪些内容明天一开始就加载。

原文的说法是「dreaming gives Claude a way to test its notes against the original transcripts」（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。

### 输入材料

原始 **session transcript**（这是 dreaming 的 ground truth）+ 已写下的 memory notes / wiki 页面（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。

### 流水线每一步（从实验设置能反推出的）

**实验一：CL-Bench 1.0 数据库任务（学习闭环）**
- 每个问题都从**全新 session** 开始，唯一例外是它能读写一个跨 session 持久化的 memory directory（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。
- 答错后会被告知正确答案，于是可以：记录失败 → 提出假设 → 验证假设 → 把结论写成规则。
- 模型能力差异直接体现为记忆组织形态：
  - Sonnet 4.6 只走到「生成假设」，memory 目录里是一堆**未验证**的猜测文件；
  - Opus 4.7 把笔记合并成**单一参考文档**，并开始标注哪些事实已核实；
  - Sonnet 5 会在 grader 判定后把每条答案标成 confirmed，答错就写修正；
  - Opus 5 第一个**闭环**：条目里同时有规则、规则的依据、早期问题的答案、以及自己踩过的坑的警告（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。

**实验二：Pokémon Red（判断「什么值得记」）**
- 开局给每个模型一个可读写的 memory 文件夹。
- Sonnet 3.7：**什么都记**，10,000 步时写了 413 个文件、225 个文件夹，拿到 1 枚徽章；到第 10,000 步开始第 4 个「master」文件夹，随后 17 步里建 6 个文件、删 9 个文件、游戏里一步没走——**记忆维护吃掉了行动预算**。
- Fable 5：2 个文件夹 9 个文件 + 一个顶层 global.md，拿到 4 枚徽章。global.md 充当仪表盘（当前目标、预先写好的道馆计划、自己的记忆使用规则），locations/ 存路线，gameplay/ 存已验证策略；例如连续 7 个球没抓到 Magikarp 后写下「如果连续 3 个球失败，就改变节奏（在菜单步骤间插入额外 wait）」。
- 结论：屏幕上每回合都能读到的信息（金钱、位置）**不值得记**；只有「想出来才有、不写就消失」的策略与规则才值得记（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。

**写入门槛（最反直觉的一条）**
- 只告诉模型「给你一个 memory 文件夹」，别告诉它怎么用：Opus 4.7 和 Opus 5 就能有效使用，并拿到明显提升。
- 反过来，**硬编码规则会削弱效果**：测试「只记失败（record only failures）」时，Opus 5 和 Opus 4.7 从记忆里获得的增益大幅下降。结论是「对强模型，给它判断显著度的自由比预先设固定规则更有效，固定规则反而会削弱性能」。
- steering 对**老模型**帮助最大：Sonnet 4.6 常常不去读 memory 目录，提示它「回答前先读记忆、并显式验证假设」几乎让它的分数翻倍；Sonnet 5 不需要提示，10 次里有 9 次自己先读（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。

**dreaming 纠错（一次具体的事故复盘）**
- 场景：Pokémon 的 Mt. Moon 入口有个单向台沿，走错就会掉回原路。Claude 把 PokéCenter 的位置记错成「东侧」，于是出门就说「Mt Moon 在后面了」并把笔记更新成「Mt Moon DONE」，几步后掉下台沿，导航工具又没显示落差，于是它推断「我往西走太远了」。
- dreaming 拿这条错误笔记去对照 transcript，发现矛盾并改写笔记；改对之后它说「现在得回去找 Mt. Moon 洞口」，最终到达 Cerulean City。
- 对照：笔记不改的那一局，掉回原路 3 次后写下「我宁可停下也不再循环」，最后没到达；无记忆那一局同样过不去（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。

**dreaming 构建新表征（wiki）**
- 语料：被收购公司 Stainless 的内部文档，约 **350,000 个文件、约 420M token**；评测集 25 个问题（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。
- 做法：**128 个 session** 里让 Opus 5 agent 探索文件、写/修互相链接的 wiki 页面、合并重复、对照源文件核对断言；session 之间用一份共享 log 协调进度。
- 结果：dreaming 从 2 个 session 扩到 128 个，25 题得分从 **13% → 48%**（graded criteria 口径）。
- 组合效应：**wiki + 搜索**一起用时，随着 wiki 变大，总分从 54% 升到 61%（只有搜索时 53%），并**每问省约 20,000 token**；只用 wiki 答题的最好成绩是 48%。

**wiki 什么时候没用（负面结果，很关键）**
- Harvey LAB（法律 brief 生成）：需要跨多文档综合的 24 道题上，用 wiki 是 **87%**，只用搜索是 73%。
- 但有些 LAB 任务里多数判分点**单文档就能检索到**，wiki 相对搜索**没有明显提升**。
- 更糟的一种：wiki 长到**比原始文档还大**——作者拿博尔赫斯《论科学的精确性》里那张和帝国一样大的地图打比方，说它「实际上什么也没抽象」（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。

**dreaming 调整表征的层级（注入）**
- dreaming 可以把某些笔记「浮到记忆层级顶端」，由 harness 在**每个 session 开始时预加载**，模型不必搜索、甚至不必知道有东西可搜（context injection）。
- 代价说得很直白：注入占 token，一条错笔记会被带进每一个 session；而且「加载了」不等于「会遵守」——Claude Code 的文档也警告过更长的指令文件会降低遵循度（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。

**dreaming 调优「记忆该往哪个方向长」**
- 指令不同，长出来的表征也不同。LAB 的一个并购任务里，给的是「怎么建 wiki」的基础指令、没说「合同条款最重要」，结果多个 agent 同时往一张共享条款表里写，**互相覆盖**，57 条判分事实只剩 41 条进了 wiki（72%）。
- 修法不是加人工规则，而是跑一个**反思闭环**：Claude 复盘失败 → 提议改指令 → 重建 wiki。改完之后每份合同一个 agent 一页、逐字引用条款，57/57 全中，100% 达成（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。

**二次 dreaming 补窟窿**
- 建 wiki 时会出现指向「还没创建的页面」的链接；第二次 dreaming 把 9 个缺失链接改指到同一文档的已有页面，并新加 3 页（含一个索引）（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。

### 成本量级

- 128 个 dreaming session 才能把 25 题从 13% 拉到 48%（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。
- wiki + 搜索每问省约 20,000 token（同上）。
- 作者自陈的开放问题：memory 需要算力维护，逐条持续校验**不现实**，建议「把 dreaming 集中在容易变化的信息上，或按记忆访问频率调 cadence」（同上）。

### 冲突去重

- 显式做过的两件事：**合并重复页面**（wiki 建设步骤之一）、**把重复链接改指到既有页面**（二次 dreaming）。没有公开「冲突解决算法」，只有流程约束 + 反思闭环（[同一篇](https://www.anthropic.com/research/components-of-agent-memory)）。

### 回滚

**没找到公开细节**（文章没有讨论「把记忆回退到某个时间点」）。

---

## 3. Claude Code：CLAUDE.md / auto memory / skills

来源：[code.claude.com/docs/en/memory](https://code.claude.com/docs/en/memory)（正文可抓）。

### 两套系统并存，分工明确

| | CLAUDE.md 文件 | Auto memory |
|---|---|---|
| 谁写 | 人 | Claude |
| 内容 | 指令与规则 | 学到的东西与模式 |
| 范围 | 项目 / 用户 / 组织 | 每个 repo 一份，worktree 之间共享 |
| 何时载入 | 每个 session | 每个 session，但**只前 200 行或 25KB** |
| 适用于 | 编码规范、工作流、架构 | 你的偏好、给它的纠正、代码里推不出来的项目背景 |

（[code.claude.com/docs/en/memory](https://code.claude.com/docs/en/memory)）

### 存储形态（可直接抄）

- 目录：**~/.claude/projects/<project>/memory/**，里面一个 MEMORY.md 索引 + 每个记忆一个主题文件（user_role.md、feedback_testing.md …）。
- MEMORY.md **一行一条**，充当索引；主题文件**不在启动时加载**，Claude 需要时用普通文件工具按需读。
- auto memory 是**机器本地**的；同一 git repo 的所有 worktree 与子目录共享一份；不跨机器、不跨云环境。
- cleanupPeriodDays 会删旧 session transcript，但**显式豁免 memory 目录**——MEMORY.md 和主题文件不被清理。
- 可用 autoMemoryDirectory 改位置（绝对路径或 ~/ 开头）；若该值来自仓库内 settings 文件，在 permissions.blockReadsOutsideWorkingDirectories 开启时既不加载也不写入。
- 主对话的 auto memory **不会载入子代理**；子代理可维护自己的 auto memory。

（以上均见 [code.claude.com/docs/en/memory](https://code.claude.com/docs/en/memory)）

### 写入门槛：硬性 200 行 / 25KB，且会「测量并报错」

- 每次会话开始只加载 MEMORY.md 的前 200 行或前 25KB（先到者为准），**超出部分不加载**。
- Claude 写 MEMORY.md 之后，Claude Code 会拿这个阈值去量：接近上限就提醒它「一行一条、把细节挪进主题文件、合并或删掉过期条目」；**已经超限时写入仍然成功，但会返回错误要求它重写索引**，因为下次加载时超出的部分会被丢掉。
- 这条限制只对 MEMORY.md；CLAUDE.md 每个文件给全文（≤4 MiB，超 4 MiB 直接整篇跳过）。
- 还给了工程化的写作硬约束：单个 CLAUDE.md 目标 **200 行以内**，越长的文件越吃 context 且**降低遵循度**；import 不会降低 context 成本，因为被 import 的文件和宿主一起加载。

（[code.claude.com/docs/en/memory](https://code.claude.com/docs/en/memory)）

### 与 dreaming 的关系

Anthropic 那篇文章把 Claude Code 的 auto memory 当作「注入层保持小」的正面例子：靠 MEMORY.md 这个索引把细节挤到下层文件，正是 dreaming 在层级上要做的事（[anthropic.com/research/components-of-agent-memory](https://www.anthropic.com/research/components-of-agent-memory)）。

### skills

本次没有单独抓 skills 的文档页；只有 memory 文档里提到 skills 会与 CLAUDE.md、hooks 一起在初始化时被询问是否创建（[code.claude.com/docs/en/memory](https://code.claude.com/docs/en/memory)）。**skills 的运行时机制本次没读到，不臆测。**

---

## 4. Letta：sleep-time agents

来源：研究博客 [letta.com/blog/sleep-time-compute](https://www.letta.com/blog/sleep-time-compute/)（2025-04-21）、论文 arXiv 2504.13171、运维文档 [docs.letta.com/guides/agents/sleep-time-agents](https://docs.letta.com/guides/agents/sleep-time-agents)。

### 架构：把「记忆管理」拆成第二个 agent

- 开启 sleep-time 的 agent 在底层**创建两个 agent**：primary 与 sleep-time agent。
- primary 能发消息、调自定义工具、查外部记忆（recall memory 查对话史、archival memory 查显式保存的记忆），但**不提供编辑 core memory 的工具**——core memory 就是存在上下文里的 memory blocks。
- 这些编辑工具挂在 sleep-time agent 上，它能同时管 **primary 的 in-context memory 和自己的**。
- 解决三个具体毛病：MemGPT 单 agent 设计里记忆工具与业务工具混在一起，导致 (a) 对话中途调记忆操作会变慢，(b) 同时调记忆工具和普通工具让可靠性下降，(c) 增量式写记忆会让记忆越用越乱。拆开后记忆管理异步进行，且能持续把 learned context 变干净。

（以上见 [letta.com/blog/sleep-time-compute](https://www.letta.com/blog/sleep-time-compute/)）

### 触发与调度

- 文档里 dreaming 由 **background subagents** 执行：复习近期对话、consolidate 有用的经验、更新记忆，不打断正在进行的工作（[docs.letta.com](https://docs.letta.com/guides/agents/sleep-time-agents)）。
- 触发时机可配（命令 /sleeptime 或 app 里的 Dream settings），两个选项：**每完成 N 个 agent step 之后**，或**上下文窗口被 compact 时**（同上一链接）。
- 运行频率与成本的关系文档讲得很直接：频率越高 token 用量越大，但 agent 修订 learned context 的机会越多（[letta.com/blog/sleep-time-compute](https://www.letta.com/blog/sleep-time-compute/)）。

### 写入门槛：可选的二次审阅

- 勾选 **Agent reviews before applying**：由第二个后台对话先审阅并修订「提议的记忆更新」，然后才落地。代价是更多模型 token，且**不会向你请求批准**（[docs.letta.com](https://docs.letta.com/guides/agents/sleep-time-agents)）。
- 注意这条与 ChatGPT 的差别：OpenAI 是「先写、后由人审」；Letta 提供的是「机器二审、不需要人」。

### 存储形态：git-backed 记忆文件系统（MemFS）

- Letta agent 用 **MemFS**（git-backed 记忆文件系统）存记忆，agent 能检视和编辑；记忆跨该 agent 的所有 conversation 共享（[docs.letta.com](https://docs.letta.com/guides/agents/sleep-time-agents)）。
- 初始化与体检：/init 引导或刷新记忆（会读 repo、按需问你的工作风格、可用子代理回顾历史编码 session）；/doctor 审计**放置位置、重复、system-prompt token 用量**（同上）。
- 显式教学：/remember 一句话；agent 自己决定这条经验归到哪一层，并把改动 **commit 到 MemFS**；/memory 或直接看 $MEMORY_DIR 可以查（同上）。
- 配额：Free 计划每个记忆仓库 **5 MiB**，Pro **50 MiB**；按每个 branch/tag 最新快照里的文件算，不含 git 历史（同上）。

### 回滚（本次调研里唯一明确做了回滚的产品）

- 大规模整理记忆时，「记忆工作流会**先备份当前仓库**，再拆分大文件、合并重复、重构层级」（[docs.letta.com](https://docs.letta.com/guides/agents/sleep-time-agents)）。配合 git-backed MemFS，回滚是可实现的。

### 成本量级

- 没有给绝对数字，只给方向：sleeptime 频率越高 token 越多；推荐的省钱玩法是「primary 用快模型（如 gpt-4o-mini）、sleep-time 用更强更慢的模型（如 gpt-4.1 或 Sonnet 3.7）」，因为 sleep-time 不受交互延迟约束（[letta.com/blog/sleep-time-compute](https://www.letta.com/blog/sleep-time-compute/)）。
- 论文层面的结论：在 AIME / GSM 这类数学基准上，sleep-time compute 是 **Pareto 改进**——把算力从高延迟的交互时刻挪到空闲时段，且不掉质量（同上）。

### 文档摄取也走这条路

- 上传一个数据源后，sleep-time agent 在后台解析并修改 primary 的记忆，写法是 **anytime** 的：primary 随时可读，不必等它想完（同上）。

---

## 5. Zep / Graphiti：时序知识图谱

来源：Graphiti README [github.com/getzep/graphiti](https://github.com/getzep/graphiti)、论文摘要 [arXiv 2501.13956](https://arxiv.org/abs/2501.13956)。

### 存储形态（这是它全部的重点）

- **事实带有效期窗口**：信息变化时旧事实被 **invalidate（作废）而不是 delete**；可以查「现在什么是真的」，也可以查「某个时间点上什么是真的」（[README](https://github.com/getzep/graphiti)）。
- **episodes + provenance**：每个实体和关系都能追溯回产生它的原始 episode（原始数据），从派生事实到来源全程可查（同上）。
- **bi-temporal**：显式双时间轴（事件发生时间 + 系统记录时间），并自动作废过期事实（README 的 GraphRAG 对照表）。
- **增量构图**：新数据立即并入，**不需要批量重算**（同上）。
- **混合召回**：semantic embedding + BM25 关键词 + 图遍历三者结合，号称不依赖 LLM 摘要、典型延迟亚秒级（同上）。
- ontology 可选「预定义」（Pydantic 模型写死实体/边类型）或「学出来」（同上）。

### 与「社区摘要」的关系（这条要说清，别混）

- Graphiti README 的对照表把 **GraphRAG** 的知识结构写作「实体聚类 + 社区摘要（community summaries）」，检索方式是「顺序 LLM 摘要」；而 Graphiti 是「时序上下文图（实体、带有效期的事实、episodes、communities）」，检索是混合检索（[README](https://github.com/getzep/graphiti)）。
- 也就是说：**community 这个概念 Graphiti 也有**，但它明确把自己和「靠社区摘要做检索」的路线区分开——它不靠 LLM 逐层摘要来回答问题，而靠图遍历 + 关键词 + 向量。
- **社区摘要何时重算、怎么增量维护：没找到公开细节。** README 只说了增量构图与作废语义，没有描述 community 的更新策略。

### 评估方式

- DMR（Deep Memory Retrieval，MemGPT 团队提出的指标）：**94.8% vs MemGPT 93.4%**（[arXiv 2501.13956](https://arxiv.org/abs/2501.13956)）。
- LongMemEval：准确率最高提升 **18.5%**，同时响应延迟降低 **90%**，作者强调长会话信息综合与长期上下文维护这类企业任务收益更明显（同上）。

### 「做梦」在这里是什么

- 它没有离线反思进程。它把「记忆会过期」这件事**编码进数据结构**（有效期 + 作废 + 双时间轴），用写入时的判定替代事后的重写。这是与 OpenAI/Anthropic 完全不同的解题路线，值得在报告里单列。

---

## 6. mem0：反向选择——只加不改

来源：README [github.com/mem0ai/mem0](https://github.com/mem0ai/mem0)（含 2026-04 新算法与 benchmark 表）。

### 2026-04 的新算法，核心是一条减法

- **Single-pass ADD-only extraction**：一次 LLM 调用，**没有 UPDATE、没有 DELETE**；记忆只累积，任何东西都不会被覆盖（[README](https://github.com/mem0ai/mem0)）。
- 其余四条改动：agent 生成的事实与用户事实**同权**入库；**实体抽取+嵌入+跨记忆链接**用来提升召回；**多信号召回**（semantic、BM25、entity 并行打分后融合）；**时序推理**（针对「当前状态 / 过去事件 / 未来计划」排序到正确的带日期实例）。

### 评估与成本（给得非常具体）

| Benchmark | 旧 | 新 | Tokens | 延迟 p50 |
|---|---|---|---|---|
| LoCoMo | 71.4 | 92.5 | 7.0K | 0.88s |
| LongMemEval | 67.8 | 94.4 | 6.8K | 1.09s |
| BEAM (1M) | — | 64.1 | 6.7K | 1.00s |
| BEAM (10M) | — | 48.6 | 6.9K | 1.05s |

- 口径说明（原文重要限定）：单趟召回（一次调用、无 agentic 循环）、top_200 检索预算；分数是**托管平台**（含开源 SDK 里没有的专有优化），开源用户「方向类似但数字不会完全一致」（[README](https://github.com/mem0ai/mem0)）。
- 评测框架开源在 [mem0ai/memory-benchmarks](https://github.com/mem0ai/memory-benchmarks)。

### 对「做梦」的意义

- 它把 Anthropic/OpenAI 那条「后台重写记忆」的路**整个跳过**：不做 UPDATE，就不需要做梦去纠错与去重；代价是记忆只增不减，长期熵增交给「时序推理 + 多信号召回」去消化。这是本项目最需要正面比较的一条路线。

---

## 7. cognee：把「记忆维护」摊成四个动词

来源：README [github.com/topoteretes/cognee](https://github.com/topoteretes/cognee)。

- 形态：文本变成**实体、关系、可检索 chunk**，代码变成**符号图**；查询时在 graph / vector / code 三类上下文里选，且**可以直接检视检索到的证据**再作答（[README](https://github.com/topoteretes/cognee)）。
- 操作面就是它宣称的记忆生命周期，四个动词：cognify（建图/建记忆）、memify（富化记忆）、**improve**（用反馈富化记忆，并把 session 知识桥接进图）、**forget**（删掉一个具体条目或整个数据集）（同上）。
- 无 LLM key 也能跑：用本地 GLiNER 做抽取、本地模型做 embedding（README 明说这是 demo 级的小模型流水线，生产版有更强的授权版本）。
- 工程现实：它把「图数据库 + 向量库 + Redis 管 session」这一套收敛成一个栈；其中 **Postgres 当图存储目前是 demo 特性**，生产版需要授权（同上）。

### 对「做梦」的意义

- improve 这个动词最接近 dreaming：**把 session 里的知识桥接回长期图**，并且在设计上允许「按反馈富化」。但 README 没有给出它的触发时机、批大小、去重策略——**这部分没找到公开细节**。

---

## 8. Memobase：profile + timeline，用「没有 agent」控成本

来源：仓库页 [github.com/memodb-io/memobase](https://github.com/memodb-io/memobase)。

- 产物形态很具体：每个用户**始终有一份 user profile 和一条 event timeline**，所以最关键的记忆**不需要预处理**，几次 SQL 就能取到，在线延迟压到 **100ms 以内**（[README](https://github.com/memodb-io/memobase)）。
- 成本控制手段写得很直白：内置**每用户 buffer 批量处理聊天**，把开销摊薄；并且**系统里刻意没有 agent**，避免 agent 循环把成本放大（同上）。
- 检索能力：自称在 LOCOMO benchmark 上拿到顶级检索表现，但强调自己不是为 RAG/search 场景设计的（同上）。
- 附带提到 Acontext（Context Data Platform）。

### 对「做梦」的意义

- 它是「在线写 profile + 离线批量整理」里**离线那一半被压到最小**的做法：用 buffer 攒批，而不是用第二个模型反思。可以作为「低成本档」的对照。

---

## 9. Google Gemini：Memory of past chats + Memory summary

### 触发与前置条件

- 需要 18 岁以上、**个人 Google 账号**（工作/学校/受监管账号不可用）、且 **Keep Activity 必须开着**（[support.google.com/gemini/answer/16598469](https://support.google.com/gemini/answer/16598469?co=GENIE.Platform%3DDesktop&hl=en)）。
- 只在 Gemini 移动 app、gemini.google.com、Chrome 里的 Gemini、手表上可用；**Gems 与 Live 对话不支持**（同上）。
- 开关路径：gemini.google.com → Settings → Personal Intelligence → Memory 开关（同上）。

### 用户可控面（写得比 OpenAI 细）

- 查「Gemini 有没有用我的历史」：直接在对话里问 Did you use any info from past chats?（同上）。
- 纠正：直接在对话里纠正它；删除：**得去 Gemini Apps Activity 删掉含该信息的聊天**，且删完有延迟才停止影响回答（同上）。
- 连接第三方 app 的情形要求**两步都做**：删聊天 + 断开 app。只断开 app，历史聊天里的信息仍可能被用；只删聊天，app 里的信息仍可能被找到（同上）。

### Memory summary（2026-11-09 起）

- 入口：Settings > Personal Intelligence，或 gemini.google.com/personalization-settings（[9to5google](https://9to5google.com/2026/11/09/google-gemini-memory-summary/)）。
- 形态：**分类列表**——The Essentials（核心背景、位置、关键关系）、Career & Professional Projects、Travel & Daily Gear、Media & Entertainment、Fitness & Lifestyle，每类若干 bullet 具体条目（同上）。
- 编辑方式：底部输入框可增删（例如 Add to my memory that I speak Japanese / Remove my old phone number from your memory）；官方称请求含糊时会追问以确保准确；右上铅笔做整体编辑；三点菜单里有 **Memory history**，看某条信息何时被添加或修改（同上）。
- 可用范围：Google AI 订阅用户、US English、Keep Activity 与 Memory 均开启；当时 Android/iOS 尚未铺开（同上）。

### 对「做梦」的意义

- 它把「记忆审计」做成**分类摘要 + 变更历史**：用户不必逐条翻聊天，可以按主题看它对你的理解。这是本次调研里最完整的「人可读记忆视图」。

---

## 10. Cursor：Memories / Rules / Skills 三分

来源：第三方详述 [localskills.sh/blog/cursor-memories-guide](https://localskills.sh/blog/cursor-memories-guide)（2026-07-05）、官方规则文档 [cursor.com/docs/rules](https://cursor.com/docs/rules)、官方论坛关于 rules vs memories 的讨论 [forum.cursor.com](https://forum.cursor.com/t/best-way-to-provide-context-rules-vs-memories/132960)。

- Memories 的形态：**句级事实**（例如 this repo uses pnpm, not npm / prefer named exports），自动带进后续对话（[localskills.sh](https://localskills.sh/blog/cursor-memories-guide)）。
- 两条创建路径：(a) 后台进程在 agent 对话中盯着「重复出现的纠正、明确陈述的偏好、解释过的项目约定」，发现就**提议**一条记忆，**保存前要你批准**；(b) 你显式说 remember this。原文那句判断很到位：未经审阅的记忆就是一条你从没同意过的隐形 system prompt（同上）。
- 边界（多数团队会忽略）：Memories **不在 repo 里、不版本化、队友看不到**，是「一个项目 × 一个人」的；Rules 放在 .cursor/rules/*.mdc，走 git 版本化并共享；Skills 走 registry，能发布、有回滚（同上）。
- 官方规则文档确认 Rules 有四种类型（Project 等），是「给 Agent 的 system-level 指令」这一层（[cursor.com/docs/rules](https://cursor.com/docs/rules)）。
- 说明：**Memories 的官方文档页本次没抓到**，上述 Memories 细节来自第三方指南与官方论坛讨论；官方只确认了 Rules 的机制。

---

## 11. GitHub Copilot Memory：按「谁能看/建/删」设计的记忆

来源：[docs.github.com/en/copilot/concepts/prompting-and-context/copilot-memory](https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-memory)。

两类记忆，权限模型完全不同：

| | 仓库级事实 | 用户级偏好 |
|---|---|---|
| 记什么 | 编码约定、架构决策、构建/测试命令、项目特定规则 | 你明确说过的非敏感偏好、审批要求、跨项目可复用的工作流 |
| 谁能看 | 对仓库有读权限且能用 Copilot Memory 的人（看仓库设置里的记忆要写权限） | 你本人；共享 agent session 的可见者；Business/Enterprise 计划下管理员也能看和导出 |
| 生效范围 | 仅同一仓库的操作 | 你所有仓库的 Copilot 交互 |
| 谁能建 | 对该仓库有写权限且开启 Copilot Memory 的人 | 只有你，来自你自己的交互 |
| 谁能删 | 有写权限且开启用户级偏好的人 | 你；Business/Enterprise 下管理员也能删 |
| 怎么引用 | 引用**支撑该事实的代码** | 引用可能**包含你说过的原话** |

（[docs.github.com](https://docs.github.com/en/copilot/concepts/prompting-and-context/copilot-memory)）

- 写入前提：只有相应设置允许该类记忆时才创建（同上）。
- 另有手工创建入口（提示 Copilot 记住一条偏好或仓库事实）与个人账户的审阅/管理页（[create-memories](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/copilot-memory/create-memories)、[manage-for-yourself](https://docs.github.com/en/copilot/how-tos/use-copilot-agents/copilot-memory/manage-for-yourself)）。
- Visual Studio 侧文档也说 memories 是让 Copilot 学项目编码标准与最佳实践、跨 session 保持一致（[MicrosoftDocs](https://github.com/MicrosoftDocs/visualstudio-docs/blob/main/docs/ide/copilot-context-overview.md)）。

### 对「做梦」的意义

- 它没有离线反思，但给了**记忆的治理模型**：同一个系统里两种记忆、两套权限、两种引用方式。这一层在做梦机制里通常被忽略，但一旦要落企业就得有。

---

## 12. 横向对照

| 产品 | 有离线进程 | 输入材料 | 产物 | 写入审批 | 冲突/过期处理 | 回滚 | 评测 |
|---|---|---|---|---|---|---|---|
| OpenAI Dreaming | 是（后台综合，步骤未公开） | 多年 chat history | 未公开（用户可见 memory summary） | 无，事后人工编辑摘要 | 未公开 | 未公开 | 自报三项：事实召回 67.9→82.8、偏好遵循 55.3→71.3、时效 52.2→75.1 |
| Anthropic dreaming | 是 | session transcript + 已有 notes/wiki | memory notes、wiki 页面、注入层 | 人可简单引导，强模型自己判显著度 | 合并重复页、重复链接改指、反思闭环改指令 | 未公开 | CL-Bench、Pokémon、Harvey LAB、25 题语料（13%→48%） |
| Claude Code | 是（auto memory 在 session 中写） | 对话与纠正 | MEMORY.md 索引 + 主题文件 | 无审批；写后自动量长度并报错 | 靠合并/删除过期条目 | 文件可手工改删；不进清理名单 | 文档给的是遵循度经验（≤200 行） |
| Letta | 是（sleep-time agent） | 近期对话、上传文档 | MemFS（git-backed 文件）、memory blocks | 可选第二后台对话审阅 | 持续重写为干净记忆 | **整理前备份仓库** | 论文：AIME/GSM 上 Pareto 改进 |
| Zep/Graphiti | 否（写入时判定） | episodes（对话 + 结构化业务数据） | 时序图：实体、带有效期的事实、episodes、communities | 无 | **作废不删除**、bi-temporal | 历史事实保留，可查任意时点 | DMR 94.8 vs 93.4、LongMemEval +18.5% 且延迟 -90% |
| mem0 | 否（只加不改） | 对话、agent 生成的事实 | 记忆条目 + 实体链接 | 无 | **不做 UPDATE/DELETE**，靠时序推理排序 | 删条目 | LoCoMo 92.5、LongMemEval 94.4、BEAM 1M 64.1 |
| cognee | 部分（improve/memify 可离线） | 文档、代码、对话 | 图 + 向量 + 代码符号图 | 无明确审批 | 未公开 | forget 删条目或数据集 | 自称 LOCOMO 顶级检索 |
| Memobase | 否（buffer 批处理） | 聊天流 | user profile + event timeline | 无 | 未公开 | 未公开 | LOCOMO（自称顶级检索） |
| Gemini | 未公开 | 历史聊天（+ 账号活动） | 分类摘要（Memory summary） | 无，事后编辑 | 未公开 | Memory history 看变更；删聊天 | 未公开 |
| Cursor | 是（后台提议） | agent 对话中的纠正/偏好/约定 | 句级事实，项目级个人级 | **保存前要你批准** | 未公开（可手动删/升级为 rule） | 删除；或「晋升」为版本化 rule | 未公开 |
| Copilot Memory | 未公开 | 会话与仓库交互 | 仓库级事实 + 用户级偏好 | 设置开关 + 权限约束 | 未公开 | 删除（含管理员） | 未公开 |

---

## 13. 没找到公开细节的地方（明确列出，不臆造）

1. OpenAI Dreaming 的**流水线步骤、存储形态、去重与回滚**：官方文章只讲产品叙事与三个指标，二手报道也未涉及实现（[openai.com](https://openai.com/index/chatgpt-memory-dreaming/)、[PCWorld](https://www.pcworld.com/article/3158111/chatgpt-new-dreaming-feature-makes-it-way-better-at-remembering-you.html)）。
2. Anthropic 的**回滚机制**：文章谈了纠错，但没谈「把记忆回退到某时刻」（[anthropic.com](https://www.anthropic.com/research/components-of-agent-memory)）。
3. Graphiti/Zep 的**社区摘要更新策略**（增量还是重算）：README 只给概念与对照（[README](https://github.com/getzep/graphiti)）。
4. cognee 的 improve 触发时机、批大小与去重策略（[README](https://github.com/topoteretes/cognee)）。
5. Cursor Memories 的**官方**文档页（只有第三方详述与论坛讨论可用）。
6. Google Gemini 的**离线反思机制**：公开材料只到「按需记忆 + 摘要可视化」。
7. **supermemory 的可工程化细节**：只读到文档索引页（memory / graph memory / SuperRAG / SMFS / namespaces 等条目名），无正文细节，故未纳入正文章节（[supermemory.ai/docs](https://supermemory.ai/docs)）。
8. Claude Code **skills 的运行时机制**：本次只读到 memory 文档里提到 skills 会被一起初始化，未读 skills 专页。

---

## 值得抄的 3 条

### 1. 把 transcript 当 ground truth，用「笔记 vs 原文」的对照来纠错

做法：离线进程拿**原始 session transcript** 去核对已写下的记忆笔记，发现矛盾就改写。Anthropic 的 Mt. Moon 案例里，这一条把「把 PokéCenter 记错方位」的错误笔记纠正过来，直接把一局从「过不去」变成「到达下一座城市」（[anthropic.com](https://www.anthropic.com/research/components-of-agent-memory)）。

理由：这是唯一**不需要额外标注数据**就能自动发现「记忆漂移」的机制——transcript 本来就在，笔记本来也在，只需要一次后台比对。而且它天然带 provenance：错在哪一句原文上，一目了然。对 Super-110 这种「多平台机器人 + 长期跑」的系统，transcript 是现成的、免维护的审计底稿。

### 2. 给注入层设硬上限，超限让写入方自己重写索引（而不是静默截断）

做法：Claude Code 只加载 MEMORY.md 的**前 200 行或前 25KB**；写完之后系统会拿这个阈值去量——接近就提醒精简，**超限时写入仍成功但返回错误，要求重写索引**，因为越界部分下次加载会被丢掉（[code.claude.com/docs/en/memory](https://code.claude.com/docs/en/memory)）。Anthropic 那篇也给了同向证据：注入内容占 token，且指令文件越长遵循度越低（[anthropic.com](https://www.anthropic.com/research/components-of-agent-memory)）。

理由：把「上下文预算」变成**可测量、会报错的硬约束**，而不是靠提示词祈祷模型自觉。关键是失败**可见**：写的人当场知道自己越界了，而不是三天后发现记忆莫名缺了一半。这一条几乎零成本就能落地到任何「每轮预载一段系统提示」的机器人上。

### 3. 产物分层：索引常驻、细节按需读

做法：MEMORY.md 一行一条做索引常驻上下文，主题文件（user_role.md、feedback_testing.md …）在启动时**不加载**，需要时用普通文件工具去读（[code.claude.com/docs/en/memory](https://code.claude.com/docs/en/memory)）。Anthropic 的 wiki 实验是同一思路的另一面：128 个 session 增量建出的互链 wiki 把 25 题从 13% 提到 48%，且 wiki + 搜索一起用时每问省约 **20,000 token**（[anthropic.com](https://www.anthropic.com/research/components-of-agent-memory)）。

理由：一次性解决「贵」和「找不到」两个问题——常驻的只有目录（几十行），真正的内容按需拉取，检索成本和上下文成本同时下降。有了索引，dreaming 也才有地方「重排层级」（把细节往下压、把指针留在上层）。

---

## 明确不该抄的 2 条

### 1. 不要做「什么都记」的全量归档

反例就是 Sonnet 3.7 在 Pokémon 里的表现：10,000 步写了 **413 个文件、225 个文件夹**，只拿到 1 枚徽章；到第 10,000 步开始建第 4 个 master 文件夹，接下来 17 步里建 6 个、删 9 个文件，**游戏里一步没走**。而 Fable 5 用 2 个文件夹 9 个文件 + 一个 global.md，拿到 4 枚徽章（[anthropic.com](https://www.anthropic.com/research/components-of-agent-memory)）。

理由：**记忆维护会挤占行动预算**，而且屏幕上每回合都能读到的信息（金钱、位置）记下来立刻过期，属于纯负债。可行的判据是 Anthropic 给的那条：只记「不写下来就会消失」的东西——策略、计划、验证过的规则。对 Super-110 来说，这意味着绝不能把群聊流水全量摘要归档。

### 2. 不要给「做梦」预先写死写入规则（例如「只记失败」）

反面证据：Anthropic 测过「只记失败（record only failures）」这条规则，结果 **Opus 5 与 Opus 4.7 从记忆里拿到的增益都大幅下降**；原文结论是对强模型「给判断显著度的自由比预先设固定规则更有效，固定规则反而会削弱性能」（[anthropic.com](https://www.anthropic.com/research/components-of-agent-memory)）。

理由：显著度判断恰恰是强模型已经具备的能力，人预写规则等于把这块能力废掉，还固化了对「什么重要」的过时假设。要改行为，正确姿势是他们用的**反思闭环**：让模型复盘失败 → 自己提议改指令 → 重建表征（同一个实验里，这一圈的产出是「每份合同一页、逐字引用条款」，把 41/57 条事实提升到 57/57）。规则应该是这条闭环的**产物**，不是输入。

---

## 附：与本项目最相关的一条对照结论

「做梦」不是唯一解。mem0 在 2026-04 直接选择 **只加不改**（无 UPDATE/DELETE），靠实体链接 + 多信号召回 + 时序推理把分数拉到 LoCoMo 92.5 / LongMemEval 94.4，同时每查 6.8K token、p50 约 1 秒（[README](https://github.com/mem0ai/mem0)）；Zep/Graphiti 则把过期问题编码进数据结构（作废不删除 + 双时间轴），拿到 DMR 94.8（[arXiv 2501.13956](https://arxiv.org/abs/2501.13956)）。

所以做 Super-110 的记忆时，需要先回答的不是「怎么实现做梦」，而是：**记忆漂移的成本，是否值得用一个后台进程去换？** 如果仅需要「不过期」，写入时的作废语义（Graphiti）或时间感知召回（mem0）可能更便宜；只有当需要**产出新的表征**（策略、规则、wiki、索引）时，dreaming 才有 Anthropic 数据支持的那个收益。
