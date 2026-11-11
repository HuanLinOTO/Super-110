# 「做梦」机制（夜间反思 / 记忆固化）开源实现调研

> 调研日期：2026-11-11。范围：开源实现与公开工程记录，只读源码 / README / design doc，**没有运行任何项目**。
> 目的：为 Super-110（DSH 插件形态的多平台机器人）判断「夜间反思 + 修正 + 固化工作流」该怎么做、不该怎么做。

## 0. 调研边界（先说不确定的部分）

- 读了完整文档并摘出可工程化参数的：**10 个**项目（下表）。
- **读不到 / 没有公开细节**的，正文里逐条标了「没找到公开细节」，不臆造：André Lund 那套系统的源码（个人系统，文章未开源）、SanctumOS 的 Dream Agent 实现（只有文档站，仓库是另外的组件）、SynapseKit 与 SkillOpt 的闸门内部实现（只有文档/README 级别的描述）。
- 下面每个参数的出处（阈值、批次大小、预算）都来自该项目自己的文档文本，链接就在那句话后面；我没有做二次验证（没跑测试、没读全部源码）。

## 1. 速查表

| 项目 | 触发 | 输入 | 步数 | 存储 | 人工审核 | 硬门槛 | 成本证据 | 代码量 | 出处 |
|---|---|---|---|---|---|---|---|---|---|
| André Lund（个人系统） | 每天两次定时（早轻 / 晚重），一次性进程，非常驻 | 当日 episodic 事件：工具调用、会话摘要、随手记 | 5（cluster→reflect→score→judge→promote/queue） | 文件系统 + git 提交 | 有：review 队列，按键接受/拒绝 | 自动写入需「置信度阈值 + ≥3 条支持事件」 | 每天 1–3 美元 | 未开源 | [文章](https://olund.dev/writing/dreaming/) |
| nmem | 三档：micro（重要度≥7）/ full（默认每 6 小时）/ nightly（UTC 23:00，需≥10 条新日志） | journal / LTM / shared / entity 六层记忆 | full 10 步 + nightly 2 步 | PostgreSQL（pgvector）+ Alembic 迁移 | 有：`conflicts_needs_review` + CLI/MCP 列出待审 | 重要度、访问次数、相似度、grounding 等级等多项阈值 | 未公开披露（nightly 预算：最多 5 次 LLM 调用） | consolidation.py 2300 行（非空非注释≈1809），conflicts.py 661 行 | [doc](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/08-consolidation.md) |
| SkillOpt-Sleep | 每晚一次（CLI `run` / 计划任务） | Claude Code / Codex / Copilot / Cursor / Pi / OpenCode 会话记录 | 5 段（harvest→mine→replay→consolidate→stage/adopt） | `~/.skillopt-sleep/` 配置 + 项目 staging 目录 + `evidence.jsonl` | 有：staged proposal，必须 `adopt` 才生效 | **held-out 任务回归闸门**（可选 `gate_no_regression`） | `max_tokens_per_night` 默认 400000；报告头打印 tokens used | `skillopt_sleep/` 45 个 py 文件，共 ~785 KB | [README](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md) |
| SynapseKit Dream Mode | `idle_30m or 02:00`（空闲 30 分钟或凌晨 2 点，可 `or` 组合），默认**不**自动开工 | 本地签名审计 trace（默认回看 24 小时）+ 可选 trace bundle | 4 个默认定时任务：distill / propose memory patches / consolidate entities / prune stale | `~/.synapsekit/dream/state.sqlite3`（SQLite）+ `audit/` 签名包 | 有：patch 一律 pending，Dream 从不自己批 | 电源/空闲 fail-closed；token 与字符双上限，超限降级为确定性蒸馏器 | `budget_tokens` 默认 100_000 / `max_trace_chars` 120_000 | 未读源码（文档级） | [doc](https://synapsekit.github.io/synapsekit-docs/docs/dream/) |
| SanctumOS Dream Agent | 每晚 `DREAM_AGENT_SCHEDULE=0 2 * * *` | 当天对话 + 历史归档（Broca/Thalamus 先冻结当日数据） | 5 阶段：Hippocampus → Neocortex → Glymphatic → 清理 | 长期知识结构（dossier/timeline/ledger）+ 索引 | 文档未写人工审核环节 | `QUALITY_THRESHOLD=0.8`、`BUDGET_HOURS=2`、`MAX_THREADS=3` | 每秒处理量给了（1000 msg/min 等），钱没给 | 未开源（文档站） | [doc](https://sanctumos.org/docs/components/dream-agent) |
| clawdreamer | 每日 cron 03:00（另 02:00 先跑 session-flush 逼出当天的 episode 文件） | `episodes/YYYY-MM-DD.md` 每日 markdown | 15 步 / 3 阶段（NREM 7 步 → REM 7 步 → Dream Log 1 步） | LanceDB（1536 维向量，schema: id/text/vector/importance/category/createdAt） | **无**（全自动，只产出 dream-log 报告） | 相似度阈值 + 每轮上限（≤7 天、≤20 条新记忆）+ 重要性衰减/软删除 | 默认 gpt-4.1-nano + text-embedding-3-small，未给金额 | 10 个 py 文件，共 ~55 KB | [DESIGN](https://raw.githubusercontent.com/EESIZ/clawdreamer/HEAD/DESIGN.md) |
| AutoDream（Agent Zero 插件） | `min_hours` / `min_sessions` 时间与会话双门槛（默认开启） | Agent Zero 的内建 `_memory` 向量库 + 待处理会话 | 分批学习（≤8 会话 + ≤16 向量记忆/批）→ 一次 consolidation | 每个 memory scope 下的 `autodream/memories/*.md` + `MEMORY.md` 索引 + `archive/<name>/<sha256>.md` | 半自动：计划先校验，写完后人工可回滚 | 24 文件 / 60,000 字符的输入预算；只允许改「已提供且未变」的文件 | stats.json 记估算 token 与调用数（非账单） | 未读源码（README + 测试清单） | [README](https://raw.githubusercontent.com/3clyp50/autodream/main/README.md) |
| aydinnyunus/sleep | 记录门槛 + 时间门槛（`--min-interval`）；`nightly` 是无人值守档 | 编码 agent 的 hooks / 扩展捕获的观察（T0） | T0 捕获 → 一次性 consolidate 成 T1 临时记忆 → 人工 `promote` 成 T2 | `~/.sleep/`（T0/T1/T2 记录 + logs + env） | 有，且是设计核心：T1 永久挂起直到 promote | 一次 consolidate 只看最新 120 条 T0；doctor 打分可豁免间隔检查 | 未给金额；给的是「no model call」的卫生检查路径 | 未读源码；自称 177 tests、0 运行时依赖 | [README](https://raw.githubusercontent.com/aydinnyunus/sleep/main/README.md) |
| Mazemaker Dream Engine | 空闲 600 秒 / 每新增 50 条记忆 / MCP 手动 / 独立 daemon | 记忆图（memories + connections，PostgreSQL） | 6 阶段：NREM → SUPERSEDES → REM → Insight → AFE/Stage S → DAE bake | PostgreSQL（pg_stat_activity 佐证）+ 边权图 | **无**（全自动，只出 telemetry） | 边权阈值、相似度阈值、每轮采样上限 | 193k 记忆 / ~1M 边、RTX：整轮 ~38 秒 | 未读源码（design doc 给了阶段与旋钮） | [doc](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md) |
| Katra Agentic Memory | 日 / 周 / 月三层定时（02:00 / 周日 03:00 / 每月 1 日 04:00） | 情景事件、语义事实、知识图谱增量、时间模式 | 3 层聚合，每层产出叙事（250/350/500 词） | 4 类集合：reflective_journals / reflection_nodes / reflection_edges / philosophical_insights | 文档未写审核，但写了「按身份隔离」 | 写入范围策略：个人类记忆强制私有 | 未公开细节 | 未读源码 | [doc](https://raw.githubusercontent.com/kolegadev/Katra-Agentic-Memory/main/docs/SLEEP-CONSOLIDATION.md) |

## 2. 逐项目细节

### 2.1 André Lund：`cluster → reflect → score → judge → promote`，把工程全花在拒绝上
来源：[My agent system dreams at night（2026-07-29）](https://olund.dev/writing/dreaming/)

- **调度形态**：不是常驻 daemon，而是调度器拉起的**一次性进程**；一天两次（早晨轻活：推荐、「需要你注意什么」，晚上重活：记忆晋升）。机器关着就跳过，下一轮从「未处理的区间」继续。[来源](https://olund.dev/writing/dreaming/)
- **单写者**：多机同步状态，但**只有一台机器负责做梦**，避免两个 consolidator 抢写同一批持久文件。[来源](https://olund.dev/writing/dreaming/)
- **预算**：每轮有硬 token 上下限；打到上限就「把已经产出的东西走完闸门、记一条 overrun、下一轮接着做」，动荡的一天有已知上限成本；日常花费 1–3 美元/天。[来源](https://olund.dev/writing/dreaming/)
- **五步流水线**：① cluster（把事件 embedding 后按密度聚类，理由是一条持久事实几乎从不来自单个事件）② reflect（LLM 读每个簇，产出候选，**候选携带支持它的 event id**，provenance 全程保留）③ score（置信度 + 结构检查：足够多的独立支持事件、跨足够长的时间、不是已知事实的复述）④ judge（两个 LLM 检查：与已存事实是否矛盾、是否重复）⑤ promote or queue（高置信 + 佐证充分可自动写；其余进 review 队列，按键接受/拒绝，**接受后应用落成一个 git commit——记忆文件的历史本身就是审计日志**）。[来源](https://olund.dev/writing/dreaming/)
- **写入门槛（唯一给了具体数字的地方）**：自动晋升需要「置信度阈值 **且** 至少 **3 条**支持事件」；只有 2 条支持的候选即使 reflector 判为持久，也**不能**无人值守写入，只能进队列。作者原话的逻辑是「不是两个事件不算证据，而是两个事件不足以跳过人」。[来源](https://olund.dev/writing/dreaming/)
- **失败故事 A：静默的阈值错配**。聚类阶段允许 2 事件簇，评分阶段却静默丢弃 <3 条支持事件的所有候选——被 reflector 判为持久的 2 事件簇被结构性丢掉，既不报错也没有拒绝理由，流水线看起来全绿、晋升照常发生，只是「比该有的安静」。修法：把评分下限降到与聚类的下限一致，把「≥3 事件」的规则移到**自动晋升边界**，让候选活到 review 队列。[来源](https://olund.dev/writing/dreaming/)
- **失败故事 B：judge 让整场梦流产**。矛盾/重复两个 judge 原本把 LLM 硬错误（超时、配额抖动）直接向上抛，**中止整轮**、丢掉前面所有聚类与反思的成果；而「LLM 返回乱码」反而被优雅地按保守默认处理——作者认为这种不对称没道理。现在的策略统一为：任何 LLM 阶段硬失败都**降级到保守默认**（没发现矛盾、假定新颖），让整轮跑完；对夜间批处理，韧性优先于严格性——保守默认的代价是 review 队列里多一张卡，中止的代价是丢掉一天。[来源](https://olund.dev/writing/dreaming/)
- **固化「工作流」而不只是事实**：同一套聚类在发现「同一类流程在多天、至少 3 个实例上重复出现，且没有覆盖它的 skill」时，提议一个 skill；超过置信度阈值会**自动写一份草稿 skill 文件**。草稿是**惰性**的：在显式晋升前对所有 agent harness 不可见——人闸从「写草稿」移到了「激活草稿」。[来源](https://olund.dev/writing/dreaming/)
- **回滚**：文章只给了 git 提交这一条路径（每条被接受的写入是一个 commit），**没有**单独的 rollback 机制描述；想看更细的撤销语义：没找到公开细节。[来源](https://olund.dev/writing/dreaming/)
- **评估方式**：文章没给离线评测集或指标，只有运营层面的可观测（每轮 overrun 记录、review 队列、花销）。**没找到公开细节**。[来源](https://olund.dev/writing/dreaming/)

### 2.2 nmem：6 小时一轮的 10 步维护 + 每日一次综合
来源：[仓库](https://github.com/dayyanj/nmem) · [Consolidation 设计](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/08-consolidation.md) · [Conflict Resolution](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/09-conflict-resolution.md)

- **三档触发（这是全篇最像「生产系统」的设计）**：① micro-cycle：某条 journal 重要度 ≥7 就触发，**5 分钟冷却**，只做高重要度条目的快速晋升；② full cycle：定时器，**默认每 6 小时**；③ nightly synthesis：按 UTC 小时（**默认 23:00**）触发，要求自上次 nightly 起**至少 10 条**新 journal，否则跳过。[来源](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/08-consolidation.md)
- **full cycle 的 10 步**（每步的判据都写死了数字）：
  1. expire & promote：过 `expires_at` 的归档或晋升；重要度 ≥ `auto_promote_importance` 的直接进 LTM；
  2. importance promotion：`access_count ≥ 5`（`auto_promote_access_count`）的 journal 进 LTM；
  3. shared promotion：被 **2 个以上** agent 访问过、**3 次以上**、重要度 ≥8 的 LTM 进 Shared（「社交学习」，agent 用查询投票）；
  4. deduplication：**0.85 相似度**做 union-find 聚类 + **LLM 合并**重复簇，赢家保留最高重要度与合并后内容；
  5. auto-importance rescoring：按 record_type 给基础分（lesson 6–7、fact 4–5），+2 若有 source_material/confirmed grounding，+2 若访问速度 ≥1/天，−1 若 >7 天且零访问，最后 clamp 到 [1,10]；
  6. salience decay：>90 天未动的 LTM 每轮 −0.02（被访问但未验证的衰减更快 −0.05），地板 0.3；
  7. custom hooks：应用注册的步骤（如 nmem-sym 的聚类）；
  8. conflict resolution：处理 pending 冲突，优先级 grounding > trust > recency > importance；
  9. knowledge linking：建时间、因果、同实体、同标签的关联边；
  10. curiosity decay：降低旧 curiosity 信号。[来源](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/08-consolidation.md)
- **nightly 额外两步**：pattern synthesis（LLM 从近期 journal 抽跨切面主题，存成 `record_type=summary` 的 LTM）+ retrospective validation（拿过去的 lesson 对近期证据回测：验证通过 → confirmed grounding；被反驳 → 标记待审），**预算上限 5 次 LLM 调用/夜**。[来源](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/08-consolidation.md)
- **冲突检测是「写时」做的，不是夜里才做**：每次写 journal/LTM/shared/entity 都跑 `scan_conflicts`；判据是「文本 Jaccard ≥0.7 且 向量余弦 <0.85」——同话题但语义不一致才算冲突，写进 `nmem_memory_conflicts` 表，状态 pending。[来源](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/09-conflict-resolution.md)
- **冲突解决是四级优先**：grounding 等级（source_material 4 > confirmed 3 > inferred 2 > disputed 1），赢家比输家**高至少 1 级**才自动解决（`auto_resolve_grounding_gap=1`）→ 否则比 agent trust（可配置，默认 0.5）→ 再否则比 recency → 再否则比 importance → 全平手则 `needs_review` 交人。输家标 superseded，不删除。[来源](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/09-conflict-resolution.md)
- **存储**：PostgreSQL 表（`nmem_memory_conflicts` 有 record_a/record_b/agent_a/agent_b/similarity_score/status 字段与 status、created_at 索引），仓库另有 pgvector 初始化脚本与 SQLite/Postgres 的迁移目录。[来源](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/09-conflict-resolution.md) · [仓库](https://github.com/dayyanj/nmem)
- **审计与可观测**：`ConsolidationStats` 逐项计数（expired/promoted/duplicates_merged/conflicts_auto_resolved/conflicts_needs_review/lessons_validated/lessons_disputed/salience_decayed/patterns_synthesized/links_created/duration_seconds），并有 `is_converged` 收敛判定与 `_step_time` 每步计时。[来源](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/08-consolidation.md)
- **代码量与可复用性**：`src/nmem/consolidation.py` 2300 行（非空非注释 ≈1809）、`conflicts.py` 661 行、`importance.py` 192 行；仓库 Python，克隆体积约 4.2 MB，7 stars，最后推送 2026-10-16。[来源](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/src/nmem/consolidation.py) · [仓库元数据](https://github.com/dayyanj/nmem)
- **成本**：除 nightly 的 5 次 LLM 调用上限外，**没找到公开的金额或 token 量级**。[来源](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/08-consolidation.md)

### 2.3 SkillOpt-Sleep：唯一把「夜间改动」放到 held-out 任务上回归闸门的
来源：[docs/sleep/README.md](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md) · [仓库](https://github.com/microsoft/SkillOpt)

- **一晚的形状（原文一行流程图）**：harvest（抓 Claude Code / Codex / Copilot / Cursor / Pi / OpenCode 的会话）→ mine recurring tasks → 用配置的后端 replay → consolidate（reflect → bounded edit → **GATE on real held-out tasks**）→ stage proposal →（人）adopt。[来源](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md)
- **写入门槛是「不许变差」的回归**：`gate_no_regression=true` 时，每个验证任务都必须在 `gate_metric` 下保持或提升；检查同时作用于中间候选与最终 fresh replay；**缺结果或分数非有限也会 block 候选，分数缺失直接 abort 评估**。默认 `false` 只是兼容性考虑。[来源](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md)
- **预算**：`max_tokens_per_night` 默认 **400000**；在 consolidation 前、skill/memory 编辑前、最终验证 replay 前、held-out test replay 前、每个 per-skill fan-out 组前各检查一次；没开始的步骤会写进 `report.md`（例：`max_tokens_per_night reached (431870 of 400000 tokens); skipped: memory edits, final validation replay`）。作者明确它是**软上限**：已开始的步骤一定跑完，所以实际可能超一点；**没有**时间预算。[来源](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md)
- **被跳过时也不瞎判**：最终验证 replay 被预算跳过时，闸门用「已经给同一份 skill/memory 打过分的验证 replay」（没保留编辑 → baseline replay；保留过编辑 → 最后一次保留编辑的 trial replay）来判，不基于半份证据。[来源](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md)
- **污染与泄露的边界**：judge 的原始证据与被送进优化器的反馈显式分离——rule judge 会把「失败的 regex」压成一句语义描述再进 reflection（防止规则模仿 regex），非 rule judge 则**fail-closed** 只给通用句（防止 verifier 泄露），代价是丢掉一部分有用反馈；作者自己写清「这不是对任意类型都保住优化质量」。[来源](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md)
- **状态与审计**：配置 `~/.skillopt-sleep/config.json`（回退 config.yaml）；每晚在项目 staging 目录写 `report.md` / `report.json` / `diagnostics.json`，另有 `evidence.jsonl`（逐字段截断、尽力脱敏的 miner/replay/judge/reflection 提示与回复），可用 `evidence_log:false` 关闭。[来源](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md)
- **采纳是显式命令**：`skillopt-sleep adopt --legacy` / `--skill NAME` / `--all-skills`；`auto_adopt` **永不**晋升 per-skill fan-out 提案。[来源](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md)
- **dream 相关的两个可调机制**（默认都关）：`dream_rollouts`（每题跑 K 次，从好坏对比学）、`recall_k`（把最相似的 K 条历史任务召回进今晚的梦里）、`dream_factor`（每题派 N 个合成变体）。[来源](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md)
- **评估方式（这是本报告里唯一有对照实验数据的）**：5 晚 × 每晚 10 个新的真实任务，night 1 前与 night 5 后各打一次 held-out test；optimizer = GPT-5.5，单 seed。SearchQA（1400 条 held-out，SQuAD exact-match）上 `recall_k=10` 0.802 → 0.834（+3.1 点），`recall_k=20` 0.803 → 0.848（+4.5 点）；SpreadsheetBench 0.279 → 0.314（+3.6）。作者同时写清「在饱和或噪声大的基准上效果平，单 seed 波动 ±1–2 点，<1.5 点当噪声」。[来源](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md)
- **代码量**：`skillopt_sleep/` 45 个 py 文件、共 ~785 KB（`backend.py` 131 KB、`staging.py` 130 KB、`cycle.py` 55 KB 最大）。[来源](https://github.com/microsoft/SkillOpt/tree/main/skillopt_sleep)

### 2.4 SynapseKit Dream Mode：只提议、不自动应用，且带签名审计
来源：[Dream Mode 文档](https://synapsekit.github.io/synapsekit-docs/docs/dream/)

- **触发**：`schedule` 支持 `idle_<N>m`/`idle_<N>s` 与 `HH:MM` 两类，用 `or` 组合，默认 `idle_30m or 02:00`；`run_forever()` 按 `poll_seconds`（默认 60）轮询。构造 `DreamMode` 本身**不启动任何任务**，只有显式 `run_once()`/`run_forever()` 才干活。[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/)
- **输入**：回放最近 `lookback_hours`（默认 24）的本地**签名审计 trace**，外加可重复传入的 `trace_bundles`。[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/)
- **四个默认定时任务**：`distill_lessons`、`propose_memory_patches`、`consolidate_entities`、`prune_stale`（可用 `tasks` 取子集）。[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/)
- **写入门槛（「三个绝不」）**：memory patch 走 `require_approval=True`，落在和普通提案一样的待审队列，**Dream 从不自己批**；实体合并只出 `MeshConsolidation` 报告（left_path/right_path/score/reason），**不自动合并**；陈旧记忆只标记（`StaleMemory`：path/age_days/reason），**从不删除**。[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/)
- **fail-closed**：`require_plugged_in` 默认 true，电源状态无法判定或电池供电时 `run_once` 返回 skipped 而不是硬跑。[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/)
- **越界就降级而不是跳过**：`budget_tokens`（默认 100_000）与 `max_trace_chars`（默认 120_000）任一将超限时，蒸馏**静默降级**为 `DeterministicLessonDistiller`（非 LLM 的启发式），整轮照样产出。[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/)
- **存储与审计**：`state_path` 默认 `~/.synapsekit/dream/state.sqlite3`（SQLite 存 trace 与历史 run），`audit_dir` 默认 `~/.synapsekit/dream/audit` 写签名审计包；每安装一份持久 Ed25519 私钥（0600），可 `verify(..., trusted_keys=...)` 得到 MATCH，**不 pin 公钥时上限是 UNVERIFIABLE**（自签名只证明内部一致）；`dream status` 走只读存储，不会生成签名密钥。[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/)
- **成本**：只有 token/字符上限，**没找到金额量级**。[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/)

### 2.5 SanctumOS Dream Agent：三个「神经模块」+ 全用环境变量配
来源：[Dream Agent 文档](https://sanctumos.org/docs/components/dream-agent)

- **触发与预算全是环境变量**：`DREAM_AGENT_ENABLED=true`、`DREAM_AGENT_SCHEDULE="0 2 * * *"`、`DREAM_AGENT_BUDGET_HOURS=2`、`DREAM_AGENT_MAX_THREADS=3`、`DREAM_AGENT_QUALITY_THRESHOLD=0.8`。[来源](https://sanctumos.org/docs/components/dream-agent)
- **流水线（5 阶段）**：准备（Broca/Thalamus 冻结当日数据）→ Hippocampus（从原始对话抽知识候选）→ Neocortex（并入长期结构）→ Glymphatic（压缩索引、标记被取代的信念）→ 清理并重置日缓冲。[来源](https://sanctumos.org/docs/components/dream-agent)
- **每阶段产出物是具名的**：Hippocampus 出分层摘要（turn → topic → thread）、SPO 事实（带时间、来源、置信度）、主题、未闭环问题、逐段 embedding；Neocortex 出 dossier / timeline / ledger / relationship map；Glymphatic 出压缩索引、摘要层级、supersession 标记。[来源](https://sanctumos.org/docs/components/dream-agent)
- **防污染的三条设计信条**：「append-only truth」（旧断言被 supersede，不删除；原始记录不可变；每次改动可追踪可逆）、「provenance everywhere」（每个派生物都能追回源消息 id、保留时间戳、记录 transform 版本）、「deterministic consolidation; freeform dreaming」（知识固化要稳定准确，胡思乱想另开一个高温度的「dream journal」，**不写进核心知识库**）。[来源](https://sanctumos.org/docs/components/dream-agent)
- **性能与压缩**：Hippocampus ~1000 消息/分钟、Neocortex ~100 知识项/分钟、Glymphatic ~1000 索引操作/分钟；压缩比 70–80%、索引体积降到原始的 10–15%。[来源](https://sanctumos.org/docs/components/dream-agent)
- **审核**：文档里没有人工审核队列的描述——**没找到公开细节**。[来源](https://sanctumos.org/docs/components/dream-agent)
- **回滚**：只给了「supersession 标记 + 不可变原始记录 + 完整审计链」这个方向，没有具体撤销接口——**没找到公开细节**。[来源](https://sanctumos.org/docs/components/dream-agent)

### 2.6 clawdreamer：把 15 个步骤和每个阈值都写进 DESIGN.md 的最小实现
来源：[README](https://github.com/EESIZ/clawdreamer) · [DESIGN.md](https://raw.githubusercontent.com/EESIZ/clawdreamer/HEAD/DESIGN.md)

- **触发**：每日 cron（建议 03:00）；另有一个 02:00 的 `session-flush` 定时器，先自动发 `/new` 把当天对话逼成 episode 文件，再让 Dreamer 03:00 读。[来源](https://github.com/EESIZ/clawdreamer)
- **输入**：`episodes/YYYY-MM-DD.md` 与 `YYYY-MM-DD-slug.md`（自由文本，agent 白天的流水）；处理完移到 `episodes/archive/`。[来源](https://github.com/EESIZ/clawdreamer)
- **NREM（7 步）**：载入 episode → 切成语义块 → 生成 embedding → **余弦 >0.75** 聚类 → 每簇 LLM 蒸馏事实 → 与既有记忆去重（相似度 **>0.9** 跳过）→ 以动态重要度入库。[来源](https://raw.githubusercontent.com/EESIZ/clawdreamer/HEAD/DESIGN.md)
- **REM（7 步）**：载入全部语义记忆 → 只在「新 vs 旧」之间检测冲突（作者注明 O(N*M)）→ 分类为 `state_change` / `different_aspects` / `unrelated` → state_change 合并成一条带历史上下文的记忆（「model changed to Claude」+ prev「model was Gemini」）、different_aspects 合并成更全面的记忆 → 重要性衰减（未召回的记忆逐渐变淡，默认 0.05/天）→ **低于 0.15 软删除** → 归档 episode。[来源](https://raw.githubusercontent.com/EESIZ/clawdreamer/HEAD/DESIGN.md)
- **第三阶段 Dream Log**：每轮产出 `dream-log/YYYY-MM-DD_HHMM.md`，列出新增/合并/软删除/冲突处理，作为透明审计。[来源](https://raw.githubusercontent.com/EESIZ/clawdreamer/HEAD/DESIGN.md)
- **存储**：LanceDB `lancedb/memories.lance`，schema = id / text / vector(1536) / importance(0–1) / category / createdAt；另有 `memory-archive/` 存合并前快照。[来源](https://raw.githubusercontent.com/EESIZ/clawdreamer/HEAD/DESIGN.md) · [README](https://github.com/EESIZ/clawdreamer)
- **防污染手段**：每轮硬上限 `MAX_EPISODES_PER_RUN=7`、`MAX_NEW_MEMORIES=20`；冲突阈值 `CONTRADICTION_SIMILARITY=0.70`；软删除而非硬删；**没有人工审核**（全自动）。[来源](https://github.com/EESIZ/clawdreamer)
- **出错时的可观测**：Dreamer 被设计成「agent 不该知道它存在」，出错（配额、网络）直接告警给**操作员**，支持 telegram / slack / webhook，绕开 agent。[来源](https://github.com/EESIZ/clawdreamer)
- **成本**：默认 LLM `gpt-4.1-nano`（可选 MiniMax M2.5 作低成本替代），embedding `text-embedding-3-small`，可全切本地 Ollama（`qwen2.5:3b` / `nomic-embed-text`）——**给了降本路径但没给金额**。[来源](https://github.com/EESIZ/clawdreamer)
- **代码量**：10 个 py 文件共 ~55 KB（`llm.py` 11.3 KB、`rem.py` 11.2 KB、`nrem.py` 9.9 KB）。[来源](https://github.com/EESIZ/clawdreamer)

### 2.7 AutoDream（Agent Zero 插件）：把「计划校验 + 归档 + 原子写」做到位的那个
来源：[README](https://raw.githubusercontent.com/3clyp50/autodream/main/README.md)

- **定位**：依赖 Agent Zero 内建 `_memory` 插件做向量存储/相似检索，自己只负责「反思这一趟」、prompt 契约、durable markdown、`MEMORY.md` 生成与 changelog。[来源](https://raw.githubusercontent.com/3clyp50/autodream/main/README.md)
- **触发**：`min_hours`、`min_sessions` 双门槛（默认开启），另有 `line_limit`、`consolidate_every_n_dreams`。[来源](https://raw.githubusercontent.com/3clyp50/autodream/main/README.md)
- **批次与覆盖**：每轮按 **≤8 个会话 + ≤16 条向量记忆**一批处理，语义检索用同批会话；每批之间刷新 durable 文件与索引，学习批次全部跑完后再做一次 consolidation。checkpoint 只在**所有批次与向量同步都成功后**推进到本轮开始时间，所以 dream 期间的活动仍属于下一轮；失败（含非法输出）保留旧 checkpoint、可能重放已应用的批次。[来源](https://raw.githubusercontent.com/3clyp50/autodream/main/README.md)
- **写入门槛（最值得看的一段）**：学习与 consolidation 拿到的是**完整选中的记忆文件 + 元数据**，上限 **24 个文件 / 60,000 字符 JSON**，放不下的延后、**绝不截断后替换**；只有「已提供且未变」的文件允许被更新/合并/删除；新建文件必须引用提供的 session/vector id 或源文件；**host 在真正写入前校验整份计划**，每个目标一个规范化 markdown 路径；删除必须与一个 upsert 在同一计划里出现并 `source_files` 指明原文；替换先写、再删源。[来源](https://raw.githubusercontent.com/3clyp50/autodream/main/README.md)
- **回滚**：替换或删除前把原始字节存到 `autodream/archive/<original-name>/<sha256>.md`（不在检索范围内、手动删除前一直留着）；写入用 host 的 `write_stream_atomic`，**原子性是「每文件」而不是「每合并/每轮」**，I/O 失败可能留下已应用子集、**没有自动回滚**，恢复方式是手工把归档版本拷回 `autodream/memories/<original-name>`。[来源](https://raw.githubusercontent.com/3clyp50/autodream/main/README.md)
- **产出文件清单**：`autodream/MEMORY.md`（索引）、`autodream/memories/*.md`（durable）、`archive/...`（可恢复原件）、`.dream-log.md`（每轮 changelog）、`state.json`/`vector_state.json`（书签）、`stats.json`（累计统计）。[来源](https://raw.githubusercontent.com/3clyp50/autodream/main/README.md)
- **成本可观测但非账单**：统计页给估算输入/输出 token、utility-model 调用数、上次耗时与结果；token 用 Agent Zero 的文本估算器，**不含** embedding、隐藏推理、provider 重试。[来源](https://raw.githubusercontent.com/3clyp50/autodream/main/README.md)

### 2.8 aydinnyunus/sleep：T0/T1/T2 三层 + 「记忆到底有没有用」的实测回放
来源：[README](https://raw.githubusercontent.com/aydinnyunus/sleep/main/README.md)

- **三层状态机**：T0 = 会话期捕获的一次性观察；一轮 consolidate 凝成 T1 = 临时记忆（以「未验证背景」注入下一会话）；只有人 `promote` 后才变 T2 = 永久记忆。[来源](https://raw.githubusercontent.com/aydinnyunus/sleep/main/README.md)
- **触发（双门槛，且门槛会被卫生报告豁免）**：记录门槛 + 时间门槛（`--min-interval`）；`doctor` 的发现会被打分（`--min-urgency` 默认 2），「越等越糟」的问题（积压超出读取窗口、未确认记忆仍被当作上下文送出）**可以豁免间隔检查立即跑**，报告里要写明「间隔被豁免」及豁免分数；`--min-urgency 0` 或 `--no-doctor-gate` 回到平铺策略。打分只读卫生报告、**不发模型调用**，所以无人值守路径不额外花钱。[来源](https://raw.githubusercontent.com/aydinnyunus/sleep/main/README.md)
- **读取窗口是个显式数字**：一轮只看最新 **120 条** T0；超出窗口的积压**绝不静默**——`distill --dry-run` 与每轮报告会打印被挤出窗口的条数，`status` 会预告，`doctor` 单列一条 finding；清理时按 kind 保留「重新推导代价高」的类型（偏好、流程、环境告警）。[来源](https://raw.githubusercontent.com/aydinnyunus/sleep/main/README.md)
- **写入门槛（人闸 + 类型闸）**：`promote` 拒绝把 agent 对**偏好**的解读永久化（「关于你想要什么」的陈述需要你自己的话），事实/流程/告警则由执行 promote 的人确认；拒绝信息要写明是哪条规则挡住的、怎么回答（`sleep promote <id> --confirmed-by-user` 会以 `source: user` + 确认日期写入，T1 trace 保留同一回执）。[来源](https://raw.githubusercontent.com/aydinnyunus/sleep/main/README.md)
- **分类型寿命（很实用的一张表）**：fact 4 周未重学 / 8 周未被服务；preference 13 / 26；procedure 8 / 12；environment warning 52 / 52；`doctor` 按各自的行判定而不是一个统一 cutoff，且**只报告、不降级不删除**。[来源](https://raw.githubusercontent.com/aydinnyunus/sleep/main/README.md)
- **评估方式（这条最独特）**：`measured replay` —— 同一任务在「记忆关 / 开」两种条件下各跑一次，每轮结束在 `status` 与 nightly 报告里留一行 `helps / hurts / ties`；两臂跑的是同一 prompt 时，它会说「什么都没测到」而不是报 0 分。[来源](https://raw.githubusercontent.com/aydinnyunus/sleep/main/README.md)
- **防污染**：secrets 脱敏、敌意文本隔离、机器生成的 prompt 不能冒充用户来源（provenance）；重复偏好检测（`mine`）**不发模型调用**。[来源](https://raw.githubusercontent.com/aydinnyunus/sleep/main/README.md)
- **存储**：全部在 `~/.sleep/` 下（T0/T1/T2 记录、`logs/`、`env` 授权文件 0600）；调度按平台落到 LaunchAgent（macOS）/ cron（Linux）/ Task Scheduler（Windows）。[来源](https://raw.githubusercontent.com/aydinnyunus/sleep/main/README.md)
- **代码量与工程成熟度**：自称 **177 tests passing、0 运行时依赖**、支持 9 个 coding agent 目标；我没读源码，无法核实。[来源](https://raw.githubusercontent.com/aydinnyunus/sleep/main/README.md)

### 2.9 Mazemaker Dream Engine：把「梦」做成图算法 + 给了真实吞吐数字
来源：[docs/dream-engine.md](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)

- **六个阶段**：NREM（强化 + 剪枝，spreading activation / GPU 上的 PPR 找簇，簇内边 +0.05、簇外边 −0.01、权重 <0.05 剪掉）→ SUPERSEDES（语义相似 cos ≥0.85 但某属性矛盾的成对记忆，给旧的标 `[SUPERSEDED]` 并写 `memory_revisions` 修订链）→ REM（每轮最多 800 条孤立记忆，去找「语义相关但还没连上」的，新边 `weight = similarity × 0.3`）→ Insight（全图 Louvain 社区检测，≥4 个成员的强连通社区产出一条 `derived:cluster` 摘要记忆）→ AFE/Stage S（原子事实抽取 + 每会话一次本地 LLM 调用；Stage S 按 cos ≥0.85 聚类后蒸馏成高置信模式，**产出率 ~10%，刻意保守**）→ DAE bake（全语料一次，令每个记忆的 DAE 向量 = 图上邻居 BGE-M3 嵌入的显著度加权均值，`_dae_recompute_every` 默认 5）。[来源](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)
- **触发**：空闲 `idle_threshold`（默认 **600 秒**）无 `pre_llm_call`；或每新增 **50** 条记忆（`memory_threshold`）；或 MCP 工具 `mazemaker_dream` 手动；或独立 daemon（无空闲门控）。交互时会**暂停/恢复**：每个 `pre_llm_call` 暂停、`post_llm_call` 恢复，避免和交互式 LLM 抢算力。[来源](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)
- **采样（对「只回放最近一段」的正面回应）**：三切片混合 `recent 0.5 / random-old 0.3 / low-salience 0.2`；random 切片的作用是让每条记忆每轮都有非零回放概率，否则老记忆永远不再被强化、静默衰减到剪枝线以下；REM 用变体 `sample_isolated_for_dream` 只取边数 < `max_connections` 的孤立记忆。[来源](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)
- **存储**：PostgreSQL（文档给了 `pg_stat_activity` 排查与 `cancel_backend(pid)` 的运维手法，说明记忆与边在 PG 里）；embedding 用 BGE-M3，GPU 可用时 PPR 走 CUDA。[来源](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)
- **成本量级（唯一给了真实吞吐的）**：193k 记忆 / ~1M 边 / RTX 级 GPU，默认旋钮下整轮从「CPU 版永远跑不完」优化到 **~38 秒**（NREM ~16s、REM ~12s、Insight ~2s），约 95 轮/小时；每 ~2 小时全语料被随机切片覆盖一次。[来源](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)
- **失败教训（作者自己写进文档的）**：① REM 的 FK 崩溃——桥接候选可能来自 GPU 缓存而底层记忆已被 NREM 剪掉，导致整批中止，修法是每次写桥接前对两个端点 anti-join；② Insight 因为一个 `self.backend` 拼写错误连续两天静默产出 0 条记忆，修法是把所有阶段的异常从 `logger.debug` 改成 `logger.warning(..., exc_info=True)`，让「静默失败链」暴露。[来源](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)
- **审核**：**无人工审核**，只有 telemetry（`mazemaker_dream_stats` 给每阶段计数）。[来源](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)

### 2.10 Katra Agentic Memory：把「做梦」当成叙事与自我模型，而不是事实维护
来源：[docs/SLEEP-CONSOLIDATION.md](https://raw.githubusercontent.com/kolegadev/Katra-Agentic-Memory/main/docs/SLEEP-CONSOLIDATION.md)

- **三层节奏（唯一给了叙事长度目标的）**：日（02:00，回看 24 小时，叙事 ~250 词，聚焦当天情绪纹理与关键领悟）、周（周日 03:00，回看 7 天 + 7 篇日叙事，~350 词，找跨日模式与复现主题）、月（每月 1 日 04:00，回看 30 天 + 4 篇周叙事，~500 词，看身份变化与哲学一致性）。[来源](https://raw.githubusercontent.com/kolegadev/Katra-Agentic-Memory/main/docs/SLEEP-CONSOLIDATION.md)
- **写入目标**：四类集合——`reflective_journals`（第一人称叙事）、`reflection_nodes`（带情绪签名的实体）、`reflection_edges`（felt 关系，如 `feels_frustrated_by`）、`philosophical_insights`（跨周期增强的原则）。[来源](https://raw.githubusercontent.com/kolegadev/Katra-Agentic-Memory/main/docs/SLEEP-CONSOLIDATION.md)
- **防污染（这条很具体）**：**按身份隔离**——每次巩固按 identity 跑，写出的产物都是 personal kind（`journal`/`reflection`/`emotional`/`insight`），写作用域策略强制只对自己可见（带作者的 `user_id`，永不写入共享 `my-team` scope），实现在 `server/src/services/memory/write-scope-policy.ts`。[来源](https://raw.githubusercontent.com/kolegadev/Katra-Agentic-Memory/main/docs/SLEEP-CONSOLIDATION.md)
- **与事实层的关系**：明确分层——事实流水线回答「发生了什么」，睡眠巩固回答「它意味着什么、感觉如何、我在变成谁」。[来源](https://raw.githubusercontent.com/kolegadev/Katra-Agentic-Memory/main/docs/SLEEP-CONSOLIDATION.md)
- **代码量 / 成本 / 审核**：未读源码，**没找到公开细节**。[来源](https://raw.githubusercontent.com/kolegadev/Katra-Agentic-Memory/main/docs/SLEEP-CONSOLIDATION.md)

## 3. 横向对比：被反复独立发明的 5 件事

1. **触发几乎都是「定时器 + 有数据才跑」，而不是常驻推理**：André Lund 是一次性进程 + 未处理区间续跑（[来源](https://olund.dev/writing/dreaming/)）；nmem 6 小时 + nightly 需 ≥10 条新日志（[来源](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/08-consolidation.md)）；SynapseKit `idle_30m or 02:00`（[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/)）；clawdreamer 每日 cron（[来源](https://github.com/EESIZ/clawdreamer)）；AutoDream `min_hours`+`min_sessions`（[来源](https://raw.githubusercontent.com/3clyp50/autodream/main/README.md)）。唯一「按事件量触发」的是 Mazemaker 的每 50 条新记忆（[来源](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)）。
2. **写入一律过闸，只是闸门位置不同**：分数 + 证据数 + 人（André Lund）、held-out 回归（SkillOpt）、pending 队列（SynapseKit）、四优先冲突裁决（nmem）、T1/T2 人审（aydinnyunus/sleep）。**没有一个**项目让「任务中的 agent 自己决定写入长期记忆」——André Lund 把这句写成了设计前提（[来源](https://olund.dev/writing/dreaming/)）。
3. **两处阈值的错配会静默吞掉产出**：André Lund 的聚类 2 事件 vs 评分 3 事件（[来源](https://olund.dev/writing/dreaming/)）；Mazemaker 的 `self.backend` 拼写导致 Insight 两天产出 0（[来源](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)）。两者的修法都是「让结构性丢弃可见」，不是调参。
4. **预算都写成显式上限，且超限要降级不能中止**：SkillOpt 400k tokens/夜（软上限）（[来源](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md)）；SynapseKit 100k tokens + 120k 字符且越界降级为确定性蒸馏（[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/)）；nmem nightly 最多 5 次 LLM 调用（[来源](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/08-consolidation.md)）；André Lund 每轮固定上下限 + overrun 记录（[来源](https://olund.dev/writing/dreaming/)）。
5. **审计形态分两派**：git / 文件历史派（André Lund 用 commit 当审计日志，[来源](https://olund.dev/writing/dreaming/)；AutoDream 每文件原子写 + sha256 归档，[来源](https://raw.githubusercontent.com/3clyp50/autodream/main/README.md)）与「签名/事件」派（SynapseKit 每轮 Ed25519 签名审计包，[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/)；nmem 用 `ConsolidationStats` 计数，[来源](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/08-consolidation.md)）。**只有 git 派**能在事后精确回答「这条记忆是谁在哪一轮改的」。

## 4. 本次调研没查清的部分


- André Lund：源码、评估指标、rollback 细节均未公开（[来源](https://olund.dev/writing/dreaming/)）。
- SanctumOS：实现代码、审核队列、回滚接口没有文档（[来源](https://sanctumos.org/docs/components/dream-agent)）。
- SynapseKit / SkillOpt：闸门内部的评分实现只见于文档与 README，没有逐行读源码（[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/) · [来源](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md)）。
- nmem：Postgres 具体表结构只读了冲突表与迁移目录，其余表未逐一核对（[来源](https://github.com/dayyanj/nmem)）。
- aydinnyunus/sleep、Katra：只读 README/设计文档，未读源码，代码量与质量未核（[来源](https://raw.githubusercontent.com/aydinnyunus/sleep/main/README.md) · [来源](https://raw.githubusercontent.com/kolegadev/Katra-Agentic-Memory/main/docs/SLEEP-CONSOLIDATION.md)）。

## 5. 值得抄的 3 条

**① 把「拒绝」做成产品：门槛 = 置信度 + 独立证据数 + 人闸，而不是一个分数。**
理由：这条记录把门槛拆成三个**独立**条件——置信度阈值、≥3 条独立支持事件、其余一律进 review 队列——并写明了为什么：「不是两个事件不算证据，而是两个事件不足以跳过人」（[来源](https://olund.dev/writing/dreaming/)）。对照之下，clawdreamer 与 Mazemaker 同样有数值阈值（聚类 0.75 / 去重 0.9 / 软删 0.15，边权 0.05 剪枝），但**没有人工审核**：clawdreamer 只留了合并前快照目录 `memory-archive/` 当后悔药（[来源](https://github.com/EESIZ/clawdreamer)），Mazemaker 的文档里没有任何回滚机制（[来源](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)）。对 Super-110 这种「一个机器人同时接 QQ/Discord/GitHub」的系统，一条被污染的记忆会同时污染所有平台的回话，这个不对称值得照抄。

**② 每个候选都带 provenance id，写入前做「计划校验」，失败留归档。**
理由：这是唯一能在事后回答「这条记忆凭什么存在」的机制，而且三家独立做到了不同深度——reflect 阶段把支持事件的 id 一路带下去（[来源](https://olund.dev/writing/dreaming/)）；AutoDream 要求新建文件必须引用提供的 session/vector id、host 在真正写入前校验整份计划、删除必须同计划内有替代 upsert、替换先写后删、原件存 sha256 归档（[来源](https://raw.githubusercontent.com/3clyp50/autodream/main/README.md)）；nmem 把冲突记录成独立表并保留 record_a/record_b/agent_a/agent_b（[来源](https://raw.githubusercontent.com/dayyanj/nmem/HEAD/docs/components/09-conflict-resolution.md)）。Super-110 的记忆最终要写进 DSH 会话/文件，这套「先出计划再落盘」的形状可以原样复用。

**③ 预算写成显式上限，且越界降级而不是中止；单写者负责写。**
理由：夜间批处理最容易死在两件事上——花超了、和别的写者抢文件。André Lund 用「一次性进程 + 单机单写者 + 每轮固定 token 上下限 + overrun 记录 + 下一轮续跑」（[来源](https://olund.dev/writing/dreaming/)）；SynapseKit 在预算将超时**降级**为非 LLM 的确定性蒸馏器而不是跳过整轮（[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/)）；Mazemaker 的交互期暂停/恢复说明「别和前台抢算力」也是同一条设计（[来源](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)）。

## 6. 明确不该抄的 2 条

**① 不要抄「无人工审核的自动合并 + 软删除」。**
理由：clawdreamer 的 REM 会直接 LLM 合并「state_change / different_aspects」并把重要度衰减到 0.15 以下就软删除（[来源](https://raw.githubusercontent.com/EESIZ/clawdreamer/HEAD/DESIGN.md)），Mazemaker 直接把低于 0.05 的边剪掉、把社区摘要写成新记忆（[来源](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)）——两者都**没有**任何 review 环节。对比之下，凡是保留了人的位置的项目，都把「自动写」限制在「draft / pending」这一层：André Lund 的 skill 草稿在被显式激活前对 harness 不可见（[来源](https://olund.dev/writing/dreaming/)），SynapseKit 的 patch 永远 pending 且「Dream 从不自己批」（[来源](https://synapsekit.github.io/synapsekit-docs/docs/dream/)），AutoDream 干脆承认「原子性是每文件、没有自动回滚」（[来源](https://raw.githubusercontent.com/3clyp50/autodream/main/README.md)）。在 Super-110 里，一条错误记忆会让机器人在群里说错话，代价远高于多按一次键。

**② 不要抄「让任务中的 agent 顺手写长期记忆」和「只回放最近一段」。**
理由：第一条是 André Lund 用整篇文章论证反面的设计前提——「几乎一切 agent 在当下觉得值得记的东西，一周后都是噪声」（[来源](https://olund.dev/writing/dreaming/)）；Mazemaker 也给出了同源的失效模式：只按 `ORDER BY created_at DESC` 采样会让老记忆永远不被回放、静默衰减到剪枝线下，所以它改成三切片混合采样（[来源](https://raw.githubusercontent.com/itsXactlY/mazemaker/main-v2/docs/dream-engine.md)）。而「随手写」的最坏形态是把**机器的猜测**写成事实：SkillOpt 专门为此把 judge 原始证据与优化器反馈切开、并对非 rule judge fail-closed（[来源](https://raw.githubusercontent.com/microsoft/SkillOpt/main/docs/sleep/README.md)），aydinnyunus/sleep 明确拒绝把 agent 对**偏好**的解读永久化、要求人用自己的话确认（[来源](https://raw.githubusercontent.com/aydinnyunus/sleep/main/README.md)）。

