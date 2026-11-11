# 做梦机制：论文与基准调研

调研日期 2026-11-11。范围：学术论文与基准，只谈能落地成代码的东西（触发、输入、流水线、写入门槛、存储形态、冲突去重、回滚、评估、成本）。每条事实后面给来源；读不到的写在 §0.3。

---

## 0. 取证说明

### 0.1 我怎么读的
arXiv 摘要页（`/abs/`）用于确认论文存在与主张；`/html/` 版用于取正文；Generative Agents 的反射逻辑直接读官方代码仓库；Auto-Dreamer 的正文取到前 ~14K 字符（摘要 + 方法动机 + Read/Write 形式化），更后面的实验细节靠检索片段与第三方精读补齐，凡是二手来源我都标了。

### 0.2 一条总纲：这批论文在争同一件事
「快获取 / 慢巩固」要不要分开。Generative Agents 把 reflection 塞进在线循环（攒够重要度就跑一次）([reflect.py](https://github.com/joonspk-research/generative_agents/blob/main/reverie/backend_server/persona/cognitive_modules/reflect.py))；LightMem 明确把 consolidation 挪到离线 sleep-time，用「解耦」换 38× token 与 30× API 调用 ([arXiv 2510.18866](https://arxiv.org/abs/2510.18866))；Auto-Dreamer 进一步把 consolidator 变成可训练的策略，只训它、冻结其余一切 ([arXiv 2605.20616](https://arxiv.org/html/2605.20616))。这条线越往后越贵，但越往后越有「可评估的行动」。

### 0.3 读不到的（不要当成我读过）
- **Auto-Dreamer 附录 prompt 原文没读到**。arXiv PDF 无法解析成文本，`/html/` 版抓取在 100K 字符处截断，正文尾部（实验表、附录、prompt 模板）取不到。我只从正文拿到工具名（`search_memory` / `check_memory` / `get_source_trace` / `synthesize`）([arXiv 2605.20616](https://arxiv.org/html/2605.20616))，以及从第三方实现的 PR 描述得知三阶段提示词命名 "Survey → Synthesize → Retire"([MIRIX PR #132](https://github.com/Mirix-AI/MIRIX/pull/132))。后者是二手。
- **LightMem 的 sleep-time 具体提示词与调度周期**没读到，摘要只给到「offline procedure that decouples consolidation from online inference」这一层 ([arXiv 2510.18866](https://arxiv.org/abs/2510.18866))。
- **Letta 的 sleep-time agents 产品文档**没核实。我只读了 sleep-time compute 论文本身（作者含 Sarah Wooders、Charles Packer，即 MemGPT 线）([arXiv 2504.13171](https://arxiv.org/abs/2504.13171))。
- **Memp 的 Build/Retrieval/Update 三种策略的具体实现**没读到细节，只有摘要级描述 ([arXiv 2508.06433](https://arxiv.org/abs/2508.06433))。
- A-MEM 在 LoCoMo Multi-Hop 上 27.02 F1 / +17.87 的数字来自二手汇总页 ([memorypapers.org](https://memorypapers.org/categories/agent-memory))，论文摘要里没有这个数。

---

## 1. Generative Agents 的 reflection：唯一有完整源码可抄的一个

这是全场唯一能把参数抄成常量的东西，因为代码公开。

**触发（阈值 + 累加器）**：persona 维护 `importance_trigger_curr`，初始等于 `importance_trigger_max`；每条新记忆（event / thought）带一个 1-10 的 poignancy 分数，从累加器里扣；**累加器 ≤ 0 且记忆流非空**时触发一次 reflection，跑完把 `importance_trigger_curr` 重置回 max、`importance_ele_n` 归零 ([reflect.py](https://github.com/joonspk-research/generative_agents/blob/main/reverie/backend_server/persona/cognitive_modules/reflect.py))。阈值默认 **150**，每次 reflection 生成 **5 条** thought（`thought_count = 5`）([scratch.py](https://github.com/joonspk-research/generative_agents/blob/main/reverie/backend_server/persona/memory_structures/scratch.py))。

**输入材料**：按 `last_accessed` 排序取最近的 `importance_ele_n` 条 event + thought 的 `embedding_key`（即记忆的原文句子）拼成一段，交给 LLM 生成 3 个 focal point；对每个 focal point 做一次检索（`new_retrieve`），拿回相关节点，再让 LLM 生成「insight + 证据下标」([reflect.py](https://github.com/joonspk-research/generative_agents/blob/main/reverie/backend_server/persona/cognitive_modules/reflect.py))。

**生成什么、怎么存**：每条 insight 落成一条 **thought 节点**，字段包括 created / expiration（`curr_time + 30 天`）、S-P-O 三元组、原文、keywords、新的 poignancy 分数、embedding，**以及 `evidence` —— 指向被引用 event 节点的 id 列表**（`generate_insights_and_evidence` 把 LLM 返回的序号映射回 `node_id`）([reflect.py](https://github.com/joonspk-research/generative_agents/blob/main/reverie/backend_server/persona/cognitive_modules/reflect.py))。

**检索怎么打分**：recency（自上次被检索起按 sandbox 游戏小时指数衰减，因子 **0.995**）+ importance（1-10 poignancy）+ relevance（embedding 余弦），三者归一化到 [0,1] 后**等权相加** ([ACM 全文](https://dl.acm.org/doi/fullHtml/10.1145/3586183.3606763))。poignancy 的打分提示词原文也在论文里：「On the scale of 1 to 10 … rate the likely poignancy of the following piece of memory」([arXiv 2304.03442v2](https://arxiv.org/html/2304.03442v2))。

**工程上值得注意的三点**：① 它**没有冲突解决**——thought 只会被追加，永不修改、永不删除，只有 30 天过期字段（而代码里过期并不真的删除）；② 有 provenance（`evidence`），但只是 id 列表，没有做校验；③ 反思只跑一次、不做二次压缩，所以长期跑会持续膨胀。

---

## 2. Reflexion / ExpeL / Voyager / AWM：经验 → 语言的四种形态

| 论文 | 巩固的产物 | 写入时机 | 存储 | 成本/效果 |
| --- | --- | --- | --- | --- |
| Reflexion | 一段自然语言自我反思，放「episodic memory buffer」 | 每次任务失败/评估后 | 内存缓冲区，按 trial 追加 | HumanEval pass@1 91%（对比 GPT-4 的 80%）([2303.11366](https://arxiv.org/abs/2303.11366)) |
| ExpeL | 从多条轨迹里抽出的 insight 列表 + 原始经验池 | 一批训练任务跑完之后（离线） | 自然语言 insight 列表 + 经验池，推理时召回 | 不需要参数更新，随经验累积稳定提升 ([2308.10144](https://arxiv.org/abs/2308.10144)) |
| Voyager | 可执行代码的「技能库」，每个技能是命名函数 | 只有通过 self-verification 的技能才入库 | 按 embedding 检索的代码库，可组合 | 3.3× 独特物品、15.3× 更快解锁科技树；跨世界复用 ([2305.16291](https://arxiv.org/abs/2305.16291)) |
| AWM | workflow（抽象动作模板） | 从成功轨迹归纳；离线（训练集）或在线（测试查询时现推） | workflow library，按相关度检索注入 | Mind2Web +24.6%、WebArena +51.1% 相对成功率 ([2409.07429](https://arxiv.org/abs/2409.07429)) |

**这四篇里唯一有「写入门槛」的是 Voyager**：技能必须先跑通并通过 self-verification 才进库 ([2305.16291](https://arxiv.org/abs/2305.16291))。其余三篇的写入是「生成即入库」，这正是 §5 里那批翻车论文的病灶。

**AWM 的在线/离线双模式**值得单独记：它明确把「先归纳再上线」和「边用边归纳」拆成两种部署形态，并给出在线模式的跨任务/跨网站泛化数据（8.9–14.0 绝对点）([2409.07429](https://arxiv.org/abs/2409.07429))。做梦机制对应的是它的离线那一半。

---

## 3. 记忆系统：分层、页面、蒸馏

**MemGPT（OS 类比的原型）**：main context / external context 两级，靠 function call 在两级间搬数据，用「interrupts」管理控制流 ([2310.08560](https://arxiv.org/abs/2310.08560))。它给的是**寻址与调度**范式，不是巩固范式——没有「反思」这一层。

**MemoryOS**：三级存储（short-term / mid-term / long-term personal），四个模块（Storage / Updating / Retrieval / Generation）。关键的两条搬运规则：**STM→MTM 用对话链 FIFO**，**MTM→LTM 用分段页（segmented page）组织**。LoCoMo 上 GPT-4o-mini 平均 F1 +49.11%、BLEU-1 +46.18% ([2506.06326](https://arxiv.org/abs/2506.06326))。这是「把 OS 的换页策略直接抄成记忆策略」的最完整一版。

**LightMem（三阶段，且真的做了离线）**：受 Atkinson-Shiffrin 模型启发，① 感觉记忆：轻量压缩 + 按主题分组，先滤掉无关信息；② 主题感知的短期记忆：把同主题的组一起总结；③ 长期记忆：**sleep-time update，用离线过程把巩固与在线推理解耦**。LongMemEval / LoCoMo 上 QA 准确率提升至多 7.7% / 29.3%，总 token 降 38× / 20.9×，API 调用降 30× / 55.5×；纯在线成本降 106× / 117× token、159× / 310× 调用 ([2510.18866](https://arxiv.org/abs/2510.18866))。**注意它的问题**：只累积不退休，见 §5。

**Nemori（用预测误差决定留什么）**：两个级联模块——Episodic Memory Integration 把原始交互变成连贯叙事，Semantic Knowledge Distillation **用 prediction error 抽 insight**。它的主张是：拿掉 importance 分数、情绪标签、事实模板这些人造启发式，改用「这条经验对未来是否可预测」作为保留判据 ([2508.03341](https://arxiv.org/abs/2508.03341))。对做梦机制的启发是**写入门槛可以是一个自监督信号，而不是一个 LLM 打分**。

**A-MEM（Zettelkasten 式笔记网）**：新记忆入库时生成结构化笔记（上下文描述、关键词、标签），再扫历史笔记找相似项建链接；并且有 **memory evolution**——新记忆会触发对**已有历史笔记**的上下文表示与属性做更新，号称让记忆网络持续细化 ([2502.12110](https://arxiv.org/abs/2502.12110))。这是全场**最危险的一处设计**，理由见 §5。

---

## 4. 可训练的巩固器：Mem-α / ReasoningBank / Memp / sleep-time / Auto-Dreamer

### 4.1 Mem-α：把「怎么建记忆」变成 RL 问题
预定义指令与工具不够用（模型不知道该存什么、怎么组织、何时更新），于是用 RL 训一个会管理记忆的 agent。训练数据是多轮交互 + 配套评估问题；agent 顺序处理信息块，学会抽取与存储、再更新记忆；**reward 直接取「对整段交互历史的问答准确率」**；记忆分 core / episodic / semantic 三层，配多个操作工具 ([2509.25911](https://arxiv.org/abs/2509.25911))。关键点：reward 与 Auto-Dreamer 同源——都用下游任务表现，而不是用「记忆写得好不好」这种代理指标。

### 4.2 ReasoningBank：从成功和失败里都蒸馏
对 agent 自判的成功与失败经验都做蒸馏，得到「可泛化的推理策略」而非原始轨迹；测试时检索相关记忆，并把新学到的东西写回。配套的 MaTTS（memory-aware test-time scaling）靠加大单任务交互预算制造对比信号，再反哺更高质的记忆 ([2509.25140](https://arxiv.org/abs/2509.25140))。**注意它的对照组设置**：「存原始轨迹」和「只存成功轨迹」都被它打败——这与 §5 里「episodic-only 与巩固器打平」的结论方向相反，两者的差别在于**蒸馏时是否用失败信号做对照**。

### 4.3 Memp：程序性记忆的 build / retrieval / update
把过去轨迹蒸馏成**细粒度逐步指令** + **高层脚本式抽象**两层，并系统比较 Build / Retrieval / Update 三种策略的差异；用一个「持续更新、纠正、废弃」的动态机制跟着新经验演进而非一次性写入 ([2508.06433](https://arxiv.org/abs/2508.06433))。它明确把 **deprecate（废弃）** 当一等操作——这是少数把「删」写进主流程的工作。

### 4.4 sleep-time compute：学术版「睡前想一遍」
在 query 到之前先离线「想」：预期用户会问什么、预计算有用量。在改写的 Stateful GSM-Symbolic / Stateful AIME 上，达到同等准确率所需 test-time compute 降约 **5×**；继续加 sleep-time 预算还能再涨 13% / 18%；把同一 context 的多个相关问题摊销后，**平均每 query 成本降 2.5×**。并且发现一个判据：**用户 query 的可预测性**与 sleep-time 的收益高度相关 ([2504.13171](https://arxiv.org/abs/2504.13171))。
这条对 Super-110 直接可用：**离线巩固的收益上限取决于「主人接下来会问什么」有多可预测**。

### 4.5 Auto-Dreamer：目前最完整的「做梦」形式化
**两时间尺度**：固定的 online writer 负责快获取（从单个 session 抽 typed memory），可训练的 offline consolidator 负责慢巩固；**task agent、retriever、writer、memory schema、token budget 全部冻结，训练时只更新 consolidator 参数，部署后只更新记忆库** ([arXiv 2605.20616](https://arxiv.org/html/2605.20616))。

**形式化（可直接抄的算子）**：
- 读：`Read(q;B) = Top-K_{e∈B} cos(φ(q), φ(n_e ⊕ s_e))` —— K 由 token 预算决定，`n_e` 是条目、`s_e` 是它的来源摘要，**拼接后再算相似度**；
- 写：`Write(B, R, T_R) = (B \ R) ∪ C_θ(R, T_R)` —— R 是被重写的区域，T_R 是该区域的 provenance 轨迹，C_θ 是巩固器 ([arXiv 2605.20616](https://arxiv.org/html/2605.20616))。

**流水线（一次巩固事件）**：region selector 给出 R ⊆ B → consolidator 把 R 当**只读证据** → 有界的 tool-use rollout（`search_memory` 搜库、`check_memory` 逐条看、`get_source_trace` 回溯原始轨迹、`synthesize` 产出）→ 生成替换集 S → `B* = (B \ R) ∪ S` ([arXiv 2605.20616](https://arxiv.org/html/2605.20616))。第三方实现把这段提示词切成三个阶段 Survey → Synthesize → Retire，并把工作区定义为「新写入的 ∪ 最近被检索的」([MIRIX PR #132](https://github.com/Mirix-AI/MIRIX/pull/132))，二手。

**为什么「退休」是结构性的**：替换语义下旧条目不默认保留，信息只有在被重新合成进 S 时才活下来，于是「抽象、去重、矛盾消解、基于省略的遗忘」变成**默认行为**而不是额外功能 ([arXiv 2605.20616](https://arxiv.org/html/2605.20616))。反过来说，CRUD 语义要控制增长就得做很多正确的删除决策，而每个删除决策只能在局部证据下做——这是 Auto-Dreamer 明确点名的对照缺陷 ([OpenReview 评审回复](https://cseweb.ucsd.edu/~jmcauley/reviews/neurips26c.pdf))。

**怎么训**：GRPO；reward = 下游任务表现 + **反事实效用项**（用随机 memory masking 估计，惩罚冗余条目、奖励承重条目）([arXiv 2605.20616](https://arxiv.org/html/2605.20616))。

**效果（Continual 部署，bank 从空开始、固定 cadence 巩固）**：
- ScienceWorld：41.1% SR vs 最强基线 UMEM 34.1%，**+7 点**；活跃 bank 6,947 tokens vs UMEM 80,918（**约 12× 更小**）；AUC 0.411 vs 0.353。task agent 是 Qwen3.5-9B，各方法共用 ([alphaXiv 精读](https://www.alphaxiv.org/abs/2605.20616)、[arXiv html](https://arxiv.org/html/2605.20616))。
- 只在 ScienceWorld 轨迹上训练，**不重训**迁移到 ALFWorld（60.2% SR，比最强基线省 6× 记忆）与 WebArena（52.3% SR，领先全部基线）([arXiv html](https://arxiv.org/html/2605.20616))。
- WebArena 只用了 **927 tokens**，而 LightMem 370,874、Mem0 43.4k ([arXiv html 检索片段](https://arxiv.org/html/2605.20616))。
- 训练/推理的 token 量级：论文表里 Reflection 约 4.68e13、AWM 9.27e13、ReasoningBank 1.36e14、Memp 8.90e13 的累计量级对比 ([OpenReview 评审回复](https://cseweb.ucsd.edu/~jmcauley/reviews/neurips26c.pdf))。

**case study 的具体差异（这是最有营养的部分）**：
① **LightMem 侧**：它的 bank 里**有 49 条是任务指令本身的改写（paraphrases of the task instruction itself）**，还有多条只是同一房间描述的重排（sink / blast furnace / table / door 换顺序）。Auto-Dreamer 侧把这些压成「两条干净的规则 + 一个流程配方」([paperdive 精读](https://paperdive.ai/episodes/064-auto-dreamer-learning-offline-memory-consolidation-for-langu.html)，二手)。
② **槽位抽象（slot abstraction）**：raw writer memory 里有三条具体记忆——「move to blue box in living room」「move to green box in bathroom」「move to red box in kitchen」，三条都不匹配当前任务，agent 于是乱撞；巩固后**一条**「move to designated container — yellow, red, purple, or orange box」，一个带槽的模板 ([paperdive 精读](https://paperdive.ai/episodes/064-auto-dreamer-learning-offline-memory-consolidation-for-langu.html)，二手)。
③ 失败归因：episode 级失败是「被场景里显著但无关的物体吸引」，巩固后把这一点写成通用规则 ([papernotes 精读](https://en.papernotes.org/NeurIPS2026/llm_agent/auto_dreamer_learning_offline_memory_consolidation_for_language_agents/)，二手)。

这三条给出的工程判据是：**巩固的价值不在「记得更多」，而在把 N 条同构的具体经验压成 1 条带变量的规则**，并且要能识别出「这条记忆其实是任务指令的复述」这种垃圾。

---

## 5. 风险：巩固后反而变差、以及记忆污染（本节是本报告的重点）

### 5.1 直接的量化反例：utility 先升后降，可以跌破「无记忆」
标题就是结论：**Useful Memories Become Faulty When Continuously Updated by LLMs** ([arXiv 2605.12978](https://arxiv.org/abs/2605.12978))。要点：
- 「随着巩固推进，记忆效用**先上升、后下降**，并且可以跌到**无记忆基线以下**」；
- 更意外的是**用 ground-truth 解来巩固也会坏**：GPT-5.4 在它原本无记忆就能解出的一组 ARC-AGI 题上，巩固后有 **54% 失败**；
- 归因**在巩固步骤本身**，不在经验质量：同一批轨迹在不同 update schedule 下产出的记忆质量不同；
- **只保留原始 episode 的对照组，与各种巩固器打平**；
- 在把 Retain / Delete / Consolidate 三个动作暴露出来的 ARC-AGI Stream 环境里，**默认保留原始 episode 的 agent 准确率是被强制巩固者的两倍**；干脆关掉巩固（只做 episodic 管理）与这个自动策略持平；
- 作者给的处方：把 raw episodes 当**一等证据**，**巩固要显式 gate，而不是每次交互后都触发**。

这条几乎逐字回答了主人的担心：**「巩固」不是免费的，触发时机错了会负收益。**

### 5.2 反思会把错误信念固化：reflection confabulation
**Honest Lying: Understanding Memory Confabulation in Reflexive Agents** ([arXiv 2605.29463](https://arxiv.org/abs/2605.29463))：
- Reflexion 式 agent 存下「自信但错误的自我诊断」，并在后续 trial 里**继续照着它行动**，尽管环境每次都重置回正确任务；
- 他们提出 log-based 指标 **RRR（Reflection Repetition Rate）** 来量化「重复依赖错误反思内容」；
- ALFWorld 里找出 **16 个 frozen 环境**，其中 **121 条反思里 0 条提到正确的目标物体**；HumanEval 有 4 个类似案例；
- 缓解方式：把开放式自诊断换成**程序化抽取 trajectory 级失败信号** → 正确物体提及率 **0% → 86%**，RRR **0.64 → 0.10**，解开 16 个里的 3 个。

工程含义：**「让模型自由反思自己为什么错」是一个已验证会失败的做法**；要让反思有依据，就得先有程序化的、可核对的失败信号（测试挂在哪、日志说什么、diff 是什么）。

### 5.3 隐式冲突：新证据推翻旧记忆，但没有「否定句」
**STALE** ([arXiv 2605.06527](https://arxiv.org/abs/2605.06527))：
- 定义 **Implicit Conflict**：后一条观察让前一条记忆失效，但**没有显式否定**，需要上下文推理与常识才能发现；
- 400 个专家验证冲突场景、1,200 个评测 query、三个探测维度：**State Resolution**（能否发现旧信念已过期）、**Premise Resistance**（能否拒绝建立在陈旧状态上的问题）、**Implicit Policy Adaptation**（能否把更新后的状态主动用于下游行为）；
- 最好模型整体只有 **55.2%**；模型经常**接受用户问题里内嵌的过时假设**；
- 提出的 CUPMem 原型方向：**write-time revision**（写入时做状态裁决）+ structured state consolidation + propagation-aware search。

对做梦机制的直接影响：巩固时**必须能识别「新记忆让旧记忆失效」**，而不是把两条都留着等检索时抽签。这也是「冲突去重」真正的难点所在——不是字符串去重，是**状态裁决**。

### 5.4 巩固的前置治理：SSGM
**Governing Evolving Memory in LLM Agents** ([arXiv 2603.11768](https://arxiv.org/abs/2603.11768)) 给了一个纯架构方案：**把 memory evolution 与执行解耦**，在**任何巩固发生之前**强制三道关——一致性验证（consistency verification）、时间衰减建模（temporal decay）、动态访问控制（dynamic access control）。它点名两个具体故障：**semantic drift（迭代摘要导致知识退化）** 与 **topology-induced knowledge leakage（敏感上下文被固化进长期存储）**。

第三条对 Super-110 是真问题：**巩固会把临时上下文永久化**。做梦流程如果不做访问控制，今晚的梦境就可能把不该固化的东西焊进记忆。

### 5.5 经验跟随导致错误传播
**How Memory Management Impacts LLM Agents** ([arXiv 2505.16067](https://arxiv.org/abs/2505.16067))：
- 实证发现 **experience-following property**：新任务输入与某条被检索记忆的输入高度相似时，agent 输出也高度相似；
- 由此产生两个故障：**error propagation**（过去经验里的不准确会复合、拖累未来）、**misaligned experience replay**（看起来正确的执行作为经验可能价值有限甚至误导）；
- 可控实验证明要**调节记忆库里的经验质量**；而且**后续任务的评估结果可以当作免费的质量标签**。

最后那句是本报告里最可落地的一条：不用另建标注流程，用「这条记忆被用之后任务成没成」反过来给记忆打分。

### 5.6 结构约束治不了语义错误
**hallucination snowballing / structure snowballing** ([arXiv 2604.06066](https://arxiv.org/abs/2604.06066))：自由文本反思会「递归地为早期错误找理由」；而只用 Outlines 约束解码强制结构化反思，**并没有改善自我纠正**，反而触发 `structure snowballing`——模型把认知预算花在满足格式上，语法对齐近乎完美但语义错误照旧。作者称之为 constrained decoding 的 **alignment tax**。

含义：**「给反思加个 JSON schema 就安全了」是错的**。

### 5.7 A-MEM 的 memory evolution 是这一节里最该盯的设计
A-MEM 让新记忆触发对**已有**笔记上下文与属性的更新 ([2502.12110](https://arxiv.org/abs/2502.12110))，但摘要层面没有任何版本、provenance、或回滚机制。这正是 SSGM 点名的 semantic drift 的生成条件 ([2603.11768](https://arxiv.org/abs/2603.11768))，也是 2605.12978 那类「巩固越多越差」的典型触发面 ([2605.12978](https://arxiv.org/abs/2605.12978))。二手分析里对它的批评也集中在这一点：memory evolution 缺少操作语义，真实系统需要 version history 与 provenance([GitHub 分析笔记](https://github.com/lhl/agentic-memory/blob/HEAD/ANALYSIS-arxiv-2502.12110-a-mem.md))。

---

## 6. 评估基准：各自测什么

| 基准 | 测什么 | 规模/形态 | 关键数字 |
| --- | --- | --- | --- |
| **LoCoMo** ([2402.17753](https://arxiv.org/abs/2402.17753)) | 超长期对话记忆：QA、事件摘要、多模态对话生成 | 每段平均 **300 轮 / 9K tokens / 最多 35 个 session**，机器-人流水线生成 + 人工校验 | 现有 LLM 在长程时间与因果动态上明显吃力；长上下文与 RAG 有改善但仍远落后人类 |
| **LongMemEval** ([2410.10813](https://arxiv.org/abs/2410.10813)) | 五项长期记忆能力：信息抽取、多 session 推理、时间推理、**知识更新**、**abstention（该说不知道）** | 500 道精编题，嵌在可自由伸缩的聊天历史里 | 商业助手与长上下文 LLM 在持续交互上**掉约 30% 准确率**；给出三阶段框架 indexing / retrieval / reading，三项优化：session 分解、fact-augmented key 扩展、time-aware query 扩展 |
| **CL-Bench** ([2606.05661](https://arxiv.org/abs/2606.05661)) | **是否真的从经验中变强**（continual learning），不是静态任务完成 | 6 个领域（软工、信号处理、疫情预测、数据库查询、策略博弈、需求预测），专家验证，任务共享可在线发现的**潜在结构** | 引入 **gain 指标**把「学习」从「原有能力」里剥出来；结论很刺：agent 常**过拟合近期观察**或**无法跨实例复用知识**，而且**专用记忆系统并没有解决它——naive ICL 反而赢过专门的记忆管理** |
| **MemBench** ([2506.21605](https://arxiv.org/abs/2506.21605)) | 记忆能力分多层：**factual / reflective** 两种层级，**participation / observation** 两种交互场景 | 自建数据集 + 基准 | 从 effectiveness、efficiency、capacity 三个维度评 |
| **STALE** ([2605.06527](https://arxiv.org/abs/2605.06527)) | 记忆的**可修正性**（新证据到来后能否改信念） | 400 场景 / 1,200 query / 150K token 上下文 | 最好模型 55.2%；三个探测维度见 §5.3 |

**CL-Bench 的结论要单独盯**：它是这五个里唯一直接问「加了记忆系统到底有没有变强」的，答案是「专用记忆系统没有解决，naive ICL 反而更好」([2606.05661](https://arxiv.org/abs/2606.05661))。这和 2605.12978 的 episodic-only 打平、Auto-Dreamer 里 AutoManual/ACE 打不过 writer-only 是同一族证据。

---

## 7. 自改上下文 vs 自改权重：ACE 与 SEAL

**ACE（Agentic Context Engineering）** ([2510.04618](https://arxiv.org/abs/2510.04618))：把上下文当**会演进的 playbook**，用 generation / reflection / curation 三步做**结构化增量更新**（不是重写整块），以此对抗两个已命名病症：
- **brevity bias**：为了简洁把领域细节丢掉；
- **context collapse**：迭代重写让细节随时间被侵蚀。
效果：agent 类 +10.6%、金融类 +8.6%，并显著降低适配延迟与 rollout 成本；**不需要标注监督**，靠自然执行反馈；在 AppWorld 榜上总体均分追平榜首生产级 agent，在更难的 test-challenge 分片上超过它（且用的是更小的开源模型）。

> **注意这里的矛盾，它对 Super-110 很重要**：ACE 自己在自己论文里是成功的（[2510.04618](https://arxiv.org/abs/2510.04618)），但在 Auto-Dreamer 的实验设置下（作者按自己的 LLM 配置重实现），**ACE 与 AutoManual 压缩过度，ALFWorld 上只有 324 / 2,318 tokens，且都打不过 unconsolidated writer-only bank，ScienceWorld 上两者甚至低于无记忆 agent**，作者的一句结论是「Compaction and utility are not obtained together by prompting alone」([OpenReview 评审回复](https://cseweb.ucsd.edu/~jmcauley/reviews/neurips26c.pdf))。同一模型不同实现、不同任务流，结论相反——**这正是「巩固可能负收益」的现场证据**，也提醒我们对任何单一论文的增益数字都要看它的任务流。

**SEAL（Self-Adapting LLMs）** ([2506.10943](https://arxiv.org/abs/2506.10943))：让模型**自己生成微调数据与更新指令（self-edits）**，可能是重组信息、指定优化超参、或调工具做数据增强与梯度更新；通过 SFT 让 self-edit 变成**持久的权重更新**；再用 RL（以更新后模型的下游表现为 reward）训「生成 self-edit」这件事本身。

对做梦机制的定位判断：**SEAL 是官能不同的一条路**——它把巩固写进权重。前半夜做梦生成 self-edit、后半夜微调，工程上要求有可回滚的 checkpoint 与 eval gate；而 Super-110 目前把 DSH 当依赖嵌入，改权重的运维成本与风险都远高于改记忆库。**但 SEAL 的「以更新后下游表现为 reward」与 Auto-Dreamer / Mem-α 完全同构**，这条 reward 设计是跨路线共识。

---

## 8. 成本量级汇总（做梦要花多少）

| 来源 | 数字 |
| --- | --- |
| LightMem | 总 token 降 38× / 20.9×，API 调用降 30× / 55.5×（LongMemEval / LoCoMo）；纯在线部分降 106× / 117× token、159× / 310× 调用 ([2510.18866](https://arxiv.org/abs/2510.18866)) |
| Auto-Dreamer | ScienceWorld 活跃记忆 6,947 tokens（对 80,918）；WebArena 927 tokens（对 LightMem 370,874）([arXiv html](https://arxiv.org/html/2605.20616)) |
| sleep-time compute | 同等准确率省约 5× test-time compute；摊销后每 query 成本降 2.5×；额外 sleep 预算再涨 13%/18% ([2504.13171](https://arxiv.org/abs/2504.13171)) |
| Generative Agents | 每 150 点累积重要度触发一次，单次产出 5 条 thought，每条一次 LLM 调用 + 一次 embedding；每条 insight 还会再打一次 poignancy([scratch.py](https://github.com/joonspk-research/generative_agents/blob/main/reverie/backend_server/persona/memory_structures/scratch.py)、[reflect.py](https://github.com/joonspk-research/generative_agents/blob/main/reverie/backend_server/persona/cognitive_modules/reflect.py)) |

做梦是**离线**的，所以真正的成本约束不是「每次调用多贵」，而是「每晚的巩固预算 × 它是否真的抬高了后续成功率」。Auto-Dreamer 用 AUC 而不是终态 SR 来衡量，正是为了让「中途变差」暴露出来 ([arXiv html](https://arxiv.org/html/2605.20616))。

---

## 值得抄的 3 条

**1. 抄「区域重写 + 显式 gate」，而不是「每条新记忆后跑一次巩固」。**
理由：这是唯一同时有正向数据和反向数据支撑的形状。反向数据是 2605.12978——巩固效用先升后降、可跌破无记忆基线，连用 ground-truth 解去巩固都能让 GPT-5.4 在原本会做的 ARC-AGI 题上失败 54%，而「只保留原始 episode」与各种巩固器打平、甚至准确率翻倍 ([2605.12978](https://arxiv.org/abs/2605.12978))；正向数据是 Auto-Dreamer 的 `Write(B,R,T_R) = (B \ R) ∪ C_θ(R,T_R)`：把巩固定义成对**一个选定区域**的一次性替换，旧条目不默认存活，信息只有在被重新合成时才留下 ([2605.20616](https://arxiv.org/html/2605.20616))。落地到 Super-110：做梦不扫全库，只处理「昨天新写入 ∪ 最近被检索」这个工作区，且**触发条件是一个显式的判据**（攒够多少条 / 距上次多久 / 有失败信号进来），不是「有变化就巩固」。

**2. 抄「原始 episode 是一等公民 + provenance 必须可回溯」，让「关掉做梦」始终是可用兜底。**
理由：2605.12978 明确说 robust memory 应把 raw episodes 当 first-class evidence，且 episodic-only 的对照组没有被任何巩固器打败 ([2605.12978](https://arxiv.org/abs/2605.12978))；Auto-Dreamer 的 consolidator 之所以能判断，是因为它有 `get_source_trace` 能回到原始轨迹，且输入里带 `T_R`（区域的 provenance 轨迹）([2605.20616](https://arxiv.org/html/2605.20616))。Generative Agents 的 thought 也带 `evidence`（指向被引用 event 的 node id），说明这条从 2023 年就是可实现的 ([reflect.py](https://github.com/joonspk-research/generative_agents/blob/main/reverie/backend_server/persona/cognitive_modules/reflect.py))。对 Super-110：每条固化下来的工作流程都必须指回「哪几次真实任务让它成立」，且**关掉做梦后系统仍能靠原始记录工作**——这样做梦出问题时的处置动作是「关掉」，不是「回滚数据库」。

**3. 抄「用下游任务表现当巩固质量的 reward / 免费标签」，并且用 AUC 而不是终态指标验收。**
理由：Auto-Dreamer 的 GRPO reward = 下游任务表现 + 反事实效用（随机 masking 估计），训练时把 task agent / writer / retriever 全冻结，只让 consolidator 承担功过 ([2605.20616](https://arxiv.org/html/2605.20616))；Mem-α 的 reward 同样是「对整段交互历史的问答准确率」([2509.25911](https://arxiv.org/abs/2509.25911))；2505.16067 进一步说明「后续任务的评估结果可以当作免费的质量标签」，并指出必须调节记忆库的经验质量，否则会 error propagation ([2505.16067](https://arxiv.org/abs/2505.16067))。落地形态：做梦的产物先写进**影子层**，接下来 N 次真实任务里被检索到就用结果给它记分，分数过线才转正；验收看**累积成功率曲线（AUC）**，因为 2605.12978 的失败模式恰恰是「终态看不出、中途掉下去」([2605.20616](https://arxiv.org/html/2605.20616)、[2605.12978](https://arxiv.org/abs/2605.12978))。

---

## 明确不该抄的 2 条

**1. 不要抄「让 LLM 自由重写已有记忆」这一族设计（A-MEM 的 memory evolution、Reflexion 的自由文本反思）。**
理由：A-MEM 让新记忆触发对**已有**笔记上下文与属性的更新，而摘要层面完全看不到版本、provenance、回滚机制 ([2502.12110](https://arxiv.org/abs/2502.12110))——这正是 SSGM 点名的 **semantic drift**（迭代摘要导致知识退化）的生成条件 ([2603.11768](https://arxiv.org/abs/2603.11768))，也是 2605.12978 里「巩固越多越差」的触发面 ([2605.12978](https://arxiv.org/abs/2605.12978))。Reflexion 式自由反思更糟：2605.29463 在 ALFWorld 的 16 个 frozen 环境里发现 **121 条反思没有一条提到正确的目标物体**，agent 却照着这些「自信但错误」的解释继续行动，RRR 0.64；换成程序化抽取失败信号后正确提及率 0% → 86% ([2605.29463](https://arxiv.org/abs/2605.29463))。而且加结构约束也救不了：强制 JSON 式反思只带来 structure snowballing，语法对齐近乎完美、语义错误照旧 ([2604.06066](https://arxiv.org/abs/2604.06066))。对 Super-110 的判断：**「修正已有工作流程」这件事必须走「保留旧版 + 写新版 + 二选一」的路径，绝不允许原地改写**；反思的输入必须是程序化的失败证据（哪条测试挂了、哪次任务失败、diff 是什么），不是「你觉得你哪里做得不好」。

**2. 不要抄「巩固=每次交互后的默认动作」，也先别抄「用 RL 训一个巩固器」。**
理由：前半句的反例已经在 2605.12978 里量化过了——巩固效用会跌破无记忆基线，作者处方就是「显式 gate 而不是每次交互后触发」([2605.12978](https://arxiv.org/abs/2605.12978))；CL-Bench 从基准侧给出同向结论：专用记忆系统没有解决持续学习问题，**naive ICL 反而赢过专门的记忆管理** ([2606.05661](https://arxiv.org/abs/2606.05661))。后半句的理由是训练前提根本不存在：Auto-Dreamer 能训 consolidator，是因为它有**可重复采样的任务流 + 冻结的 task agent + 端到端 reward**，而且训练集是 ScienceWorld 这种能自动判成败的环境 ([2605.20616](https://arxiv.org/html/2605.20616))；Mem-α 同样要专门构造「多轮交互 + 配套评估问题」的训练集 ([2509.25911](https://arxiv.org/abs/2509.25911))。Super-110 现在没有这套回路，硬上只会得到一个「用真实主人的任务流做 RL 采样」的系统——那不是做梦，那是拿生产流量当训练集。**先抄结构（区域重写、provenance、影子层、AUC 验收），等真的积累了几万条带成败标签的任务记录，再谈训巩固器。**
