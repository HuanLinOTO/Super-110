# 实现状态

> 最后更新：2026-11-19 · `pnpm check` = **1371 tests passed / 2 skipped / 104 spec files**，typecheck 覆盖 **16 个包**（core + 十个 adaptor + tool-md2img / panel / preset / worker-prompt / bundle）。

## DoD 对照

| # | 验收项 | 状态 | 证据 |
|---|---|---|---|
| 1 | 仓库内 e2e | **达成** | `packages/adaptor-onebot/tests/e2e-ingest.spec.ts` 8 项（真归一化 + 真闸门 + 真 Orchestrator + 仓库自带 MockOneBot） |
| 1b | 真机冒烟 | **部分** | 连接 / 解码 / 归一化 / 闸门 / 丢弃可观测性 / 派活 / 工人完工都已在真机验证。**「回话」这一步反而从来没走通**：那次真机请求（群 20002，非主人）派了 tk-8、17 秒收到工人报告，然后 `super110_reply` **一次都没发出去**——`sendTargets` 与 `listenGroups` 错配，而目标解析又不认白名单里的会话（陷阱 57）。已修，待真人再 @ 一次确认消息真的到了 |
| 2 | 真实 LLM 端到端一次 | **达成** | `packages/core/tests/real-llm.spec.ts`：带 key 实跑 **2 passed**（788 ms / 827 ms），覆盖「出文字 + usage 真实」与「能被诱导调用 super110_dispatch 并给出 goal」；无 key 时 2 skipped |
| 3 | WebUI 面板 | **达成** | 独立包 `@super110/panel`：REST + SSE + 看板 + 设置页。看板只放一张票（状态胶囊 / 来源 / 目标 / 报告原文，整卡可点），点进去是单列全宽的票据列表，右栏群策略，底部并排模型配置与出站预览，三个计数在标题行上；真机 `GET /super110` → 200，看板与悬停态见 `.dsh-dev/shot-board-top.png` / `shot-board-hover.png`。出站预览去掉「进度/结论」下拉，固定按结论模板检查——那是没人用的旋钮 |
| 4 | 文档 | **达成** | `architecture.md`、`cookbook-add-source.md`、`cookbook-add-tool.md`、`deploy.md`、本文件 |
| 5 | 权限栅栏（参考 koishi） | **达成** | `packages/core/src/permission`：`guest < member < admin < owner` + 五个 capability + 默认策略表 + `permissionPolicy` 覆盖；`gate.ts` 的 `maySpeak` 是它的一层皮；54 项测试含「capability × role」矩阵与 fail-closed |
| 6 | 配置项全在 `cordis.patch.yml` + 看板/分栏设置页 + 插件可挂分区 | **达成** | 读写走 `ctx.configEditor`（schema 校验 → 文件锁 → 原子写 → 该行重载）；真机：`GET /api/settings` 五个分区（模型/核心/OneBot/面板/长文转图），一个包一个分区、`POST /api/settings/super110-core` 改 `maxWorkers` 落盘并重载（浏览器里改「工人数」→ 保存 → `maxWorkers: 4` 进 patch 文件 → 再改回 3）、旧 revision 写回 409；分区是 slot（`ctx.super110Settings`），**每个包在`apply` 里用 `claimSettingsSection`（`@super110/core`）认领自己那一项**，panel 只留它自己的两行（模型是宿主的行，面板是它自己）。页面自身是可滚的（左栏与表单各自滚，保存按钮吸顶）；一行内部再分块（`SettingsSection.groups`，核心行 7 块、OneBot 行 2 块）；每个字段三层：名字（`description`）/ 控件 / 说明（`comment`），右侧带类型与取值范围（`1–16 数字`） |
| 7 | 模型交给 DSH 自己的模型管理 | **达成** | 删掉自带 `llmProvider`/`llmModel`/`superReasoningEffort`；`agents.create/resume` 的 `agentOptions` 只留 `maxTokens`，路由由 `ctx.agentDefaultModel`（`agent-default-model` 行）决定；设置页「模型」分区的选择器直接写那一行 |
| 8 | 工人按 YAGNI 干活 | **达成** | 新包 `@super110/worker-prompt`：一条 `super110:work-rules` 段（order 850，在 `PTC_ONLY` 之后、工具手册之前）只讲「少做」，8 条逐条对应实测到的过度行为（tk-3 执行一句 `echo` 回来一篇带粗体和代码块的报告，tk-5 查个 Node 版本附上工作目录与沙箱模式）。它挂在 `super110-worker` 预设的 `plugins` 里，不进任务文本；同时删掉 `buildWorkerTask` 里那句「自包含、结构清晰、给出关键数据与来源依据」——那是同一单活收到的第二份要求，方向正好相反。后又把每张票都一样的 3 条【交付要求】（不共享历史 / 报告写结论 / 说不了话）从任务文本搬进同一段：激活是全新会话，任务消息里的任何固定句子都用不上 prompt 缓存，每次派单都要重新 prefill。搬完任务文本只剩「目标 / 会话 / 发起人 / 原话」，并有测试锁住「两张不同的票不共享任何一句话，除了两个小标题」。真机：重启后模块级与 `apply` 级探针各打印一次（行真的**激活**了，不只是配好），删探针后 `GET /api/settings` 五个分区不变 |
| 9 | 看得见上下文 | **达成** | `Source` 加了读侧三件：`message(id)` 解析引用（`get_msg`）、`history(thread, n)` 带回上文（`get_group_msg_history` / `get_friend_msg_history`）、`forward(id)` 展开合并转发（`get_forward_msg`）。引用与上文在 `ingest` 里解析一次，worker 和 Super 共用；上文条数由 `leadUpCount` 控制（默认 8，0 关闭），单条截断 200 字。`super110_history` 让模型按需多翻，`super110_forward` 按需展开合并转发。三个 action 都在 SnowLuma 1.14.22 上实测过：引用 id `1774300180` → `lumiya-extra-billing-20261108.csv` |
| 10 | 第二个平台（不改内核） | **达成**（单测/契约层，未连真机） | 新包 `@super110/adaptor-telegram`：Bot API 长轮询，core 一行没改。41 项适配器测试 + 6 项 e2e（假 Bot API → 真归一化 → 真闸门 → 真 Orchestrator）。长轮询自己走 offset 并在启动时跳过积压；Bot API 没有「按 id 读一条消息」，`message()` 只能读随消息送来的引用，读不到就由内核降级。**没连过真实 api.telegram.org**（没有 token），真机冒烟待补 |
| 11 | 把平台矩阵补齐到七个 | **达成**（契约层，全部未连真机） | 一次加进 adaptor-matrix / slack / discord / feishu / dingtalk，core 仍然一行没改。各自 54–89 项测试、各带假服务端；接口能力不对等的地方一律降级不编（只有 QQ 有合并转发，只有 Matrix / Slack / Discord / 飞书能按 id 读回原句）。**七个平台都没有连过真机**，每份协议假设都写在各自 `wire.ts` 的注释和交接报告里 |
| 12b | 平台矩阵补齐到九个 | **达成**（契约层，全部未连真机） | 再加 adaptor-wecom（智能机器人长连接）与 adaptor-qqbot（开放平台官方 API，身份是 openid 不是 QQ 号）。**企微的帧格式不是官方文档抄来的**：那个说明页是 SPA，正文抓不到，格式靠对照两个独立开源实现交叉核对，没有真实机器人验证过；最可能需要实地校对的一处是 `aibot_send_msg` 要不要带 `chat_type`。QQ 官方机器人的 WS 链路在官方文档里已标注逐步下线、建议迁 webhook，届时这个包要换成回调路由 |
| 12c | 平台矩阵补齐到十个，加 GitHub | **达成**（契约层，未连真机） | 新包 `adaptor-github`：把 issue / PR 评论当成会话，`owner/repo#12` 是地址，评论正文是消息。**入站不是长连接**——GitHub 不主动推，所以轮询 `/notifications` 问「哪里有动静」，再用 `since` 拉增量评论，仍然不需要公网。用**人的账号**的 classic PAT（fine-grained 不提供 `/notifications`），发出去的评论就是这个人本人在说话。首轮只记书签不答积压、也不为记书签多发一次请求（否则五十个 watch 的会话启动就是五十次调用）；`Discussion` 这类没有 REST 评论流的 subject 记一次日志后跳过。另外注册了一个 `github` 工具，跑的就是 `gh` 命令行本身（参数数组 spawn，不过 shell），并因此进了 `SUPERVISOR_ALLOW` —— router 唯一的全局工具例外。37 项测试 + 假 GitHub。**真机已验证**：`link: up`，`self` 是令牌所属账号，`gh api /user` 经工具返回 `HuanLinOTO` |
| 13 | 整个 OneBot 接口面就是一个工具 | **达成**（契约层，未连真机） | `super110_onebot(action, params)` 透传 NapCat 的动作：`OneBotSource.call()` 让发送类过同一道限流、把成功的 `message_id` 记成自己的消息、把消息段里的本机路径读成 base64；工具自己裁 24KB、给拼错的动作名提建议、拒绝 `deniedActions` 里那 5 个不可撤销的动作（**显式写在 patch 里**，理由见下）；`actions.ts` 是 NapCat 动作名的快照，只用来提建议和校验文档，从不拦调用。线上第一轮轨迹还暴露出一个通用问题：模型会把嵌套参数**序列化成字符串**（`"{\"group_id\": \"3942560366\"}"`），而工具原先一律按「params 要是一个对象」拒绝——带参数的 8 次调用全挂在 `bad-params` 上，只有不带参数的 `get_group_list` 成功。现在先试 `JSON.parse`，是对象就照用。反直觉的一点：`params` **不能**声明成 `type: 'object'`，dsh 在 `execute` 之前就按 schema 校验，字符串根本到不了容错代码。

配套 5 份随包 skill（`onebot` / `onebot-message` / `onebot-group` / `onebot-member` / `onebot-file`），其中 `onebot` 带 156 个动作的参数速查表（从 NapCat 自己的 payloadSchema 生成）；provider 装进真的 `SkillRegistry` 有测试。**没连真机**：本机没有可连的 NapCat，待部署后验一次 `get_group_member_list`、一次 `set_group_ban` 再解、以及 router 会话里出现 catalog |
| 12 | 注释语言与用例名统一 | **达成** | 五个新包起步时按「中文注释」写（那是错的指示），后来全部转英文——仓库既有风格是英文注释 + 中文 `Config.description/comment` + 中文文档。用例名也统一英文（唯一保留的中文是 `[图片]` 这类断言对象本身） |
| 14 | worker 与 Super 双向通信 | **达成** | `super110_report` 全局注册（worker 继承、router 被白名单挡掉）、`super110_tell` 走 `sendMessage`、`super110_peek` 走 `sessionQuery`。两种汇报都 `notify` 唤醒——没人叫醒 Super，worker 中途说的话就等于没说过；唤醒不等于必须回话，`remindUnansweredTurn` 只由真人消息 arm。 |

## 真机证据（独立 `DSH_HOME` = `.dsh-dev`）

```
[super110/panel] panel mounted at /super110
[super110/onebot/default] info: connected to ws://127.0.0.1:3001
[super110] ticket board persisted (0 restored)
[super110] tools available in this deployment: md2img, working_directory
[super110] super boundary: none of the work tools are present
[super110] dropped not-listening from group:20003 (event -970905054)
[super110] dropped not-listening from group:20002 (event 999503001)
```

出站侧同样在真机上验过一条（`scripts/verify-onebot-send.mjs`，目标只允许显式指定）：

```
PASS: send_group_msg → {"message_id":1000000001}
```

浏览器侧（同一个实例，`http://127.0.0.1:3100`）：左侧栏出现「十一灵」入口，点开主区域是票据页，标题行显示「等人 0 · 在干 0 · 已结束 0」——说明 client 半包被 loader 装载、插槽注册成功、并且真的打到了自己 server 半的 `/super110/api/*`。

这六行各证明一件事：面板真的挂上了；OneBot 真的连上了；**票据域真的开了**（storage domain 在这个 profile 里可用）；**能力边界检查真的跑了**；真实群消息走完了 source → 归一化 → 闸门 → 丢弃的全程。

### 网关工具与那 5 份 skill（2026-11-16 生产部署实测）

生产容器（`s110.example.com`，NapCat 4.18.9 / OneBot v11）重建后：

```
[super110] profile 'prod' already exists; not reseeding
[super110] local overlay: /srv/super110-dsh/local.patch.yml
[super110/onebot/default] info: connected to ws://127.0.0.1:3001
[super110] super cannot use: generate_image, exa_search, exa_fetch, read, write, edit, working_directory, super110_group_files
```

最后一行是这次要的证据：被禁的名单里**没有** `super110_onebot`、也**没有** `skill`——工具注册在全局层，白名单两条都生效了。

在容器里对真 NapCat 跑同一个工具（只读动作，不发送、不改群）：

| 调用 | 结果 |
|---|---|
| `get_login_info` | `{ user_id: 10003, nickname: 灵灵灵… }` |
| `get_version_info` | `NapCat.Onebot / v11 / 4.18.9` |
| `get_group_list` | 真实群列表，7129 字符（未到 24KB，原样返回） |
| `get_group_member_list`（9 人群） | 9 条真实成员记录，65 ms |
| `get_group_member_list`（1946 人群） | `ok=true`，**610522 字节 → 只给前 60 条**，`note` 明说「返回 1946 条，共 610522 字节」 |
| `get_group_member_lists`（拼错） | `retcode 1404` + `不支持的API` + `suggestion: 是不是 get_group_member_list？` |
| `bot_exit` | `reason: denied`，**没有发出去** |
| `params: 'x'` | `reason: bad-params` |

24KB 这个数是这次第一次真撞上：1946 人 ≈ 610 KB，裁剪后 60 行——按计划「第一次真撞上时按实际情况调」，暂时不动。

### skill 工具：被 web-app 关掉的全局行，六天后又踩一次

部署后第一轮实测就暴露了真问题：`super110_onebot` 可用（router 调它，拿回 `get_login_info` 的真返回），**`skill` 不可用**——它自己说「没有 skill 这个工具，只有 github、md2img、read_image 和 super110 那一组」。

原因不是白名单，是挂载：web-app bundle 把 base 的全局 `tool-skill` 改成了 `disabled: true`（standard preset 自己挂一份，而那一行用的是同一个 id，撞上 disabled 记录之后谁都没挂上）。这和六天前 `tool-fs` 那次是同一个坑。

**判据也错了，记下来**：`tools.restrict` 的 deny 集合是「全局层 − 白名单」，所以一个根本不在全局层的工具既不会出现在 `super cannot use:` 里，也不会对任何 agent 可见。**「不在 deny 列表里」不等于「可见」**——上一轮我把日志里没出现 `skill` 当成了「已放行」。

修法和 `tool-fs` 那次一样：`deploy/profile/cordis.patch.yml` 末尾把全局那行重新打开（`- id: tool-skill` + `disabled: false`）。生产上是手工追加到卷里的 profile——`SUPER110_RESET_PROFILE=1` 会把既有的 `listenMode: denylist` 等状态一起冲掉，不能用。

重启后在**同一条会话**里再问一次，它回：

```
已添加工具：skill
思考: Now there IS a skill tool with catalog. Load onebot-group.
加载技能 onebot-group
→ 有，skill 工具在，刚用它加载了 onebot-group 喵
→ set_group_ban 参数是 group_id、user_id、duration，单位秒，上限 2592000；解禁传 duration 0 喵
```

三件事一起成立：工具在（界面标了「已添加工具：skill」）、catalog 有内容（不是列名字，是直接挑了一份）、正文真读到了（参数名、秒、2592000、解禁传 0 全部出自 `onebot-group/SKILL.md`）。

顺带确认 `ctx.skills` 服务本身一直是好的：`- id: skill`（dsh-skill）在全局层没被关，所以适配器那句 `ctx.inject(['skills'])` 一直挂着，5 份文档也一直在 catalog 里等着——缺的只是把 catalog 读出来的那个工具。

### 引用的图从来没落地（2026-11-17 生产，连着投诉三次）

11:20 / 11:26 / 11:34 三轮都在同一件事上卡住，它三次回的都是「引用那张图我看不到内容」：

```
turn 325: They quote an image from 大 and ask me to look into it. I can't see the quoted image.
          → 引用那张图我看不到内容，让他把报错截图直接发出来喵
turn 331: They keep asking me to read a quoted image. I can't see.
```

**不是工具缺了，也不是下载不出去。** 两层证据：

- 直接发的图一直在落地：`/srv/super110-dsh/super110/inbox` 里 73 个文件，最新几个和入站时间对得上；真实 QQ 图 URL（`multimedia.nt.qq.com.cn/download?...&rkey=…`）在容器里实测能下、能认出 PNG（81KB / 417KB 两个文件）。
- 但会话里 `<msg>` 正文提到 `[图片]` 的 10 条报文中，带 `<image path=…>` 的只有 3 条，而没带的**每一条都是** `[引用 某人：\[图片\]]`。

根因在 `resolveQuote`：`source.message()` 返回的 `HistoryEntry` 带着 `attachments`，取的时候只要了 `text`，附件拿到手就丢了。于是引用一条截图，报文里只剩七个字符的占位符——`read_image` 无路可走，模型说「看不到」是照实回答。

修法（`fix(core): 引用的图片也落地`）：落地那段抽成 `Orchestrator.land()`，被引用的附件走同一份（同目录，模型在同一轮里按路径读）；`renderInbound` 把已落地的标签写进引用的方括号里：

```
[引用 大(10005)：[图片] <image path="/srv/super110-dsh/super110/inbox/….jpg" name="….jpg"/>]
```

没落地的不写——一个不存在的路径比占位符更难查。用例 `lands a quoted picture` 断言的是磁盘上的字节，不是那句话本身。

**同一类漏还留着两处，按 YAGNI 先不动**：上文（`<context>`）里的 `[图片]` 和 `super110_forward` 展开出来的图同样没有路径。前者要按 `leadUpCount` × 每条下载，后者是把一整段转发全落一遍；等真有人那么用再说。

### 关于 `super boundary: none of the work tools are present`

这不是「边界没生效」，而是**这个瘦 profile 里没有可禁的工具**。DSH 的工具来自 **agent preset** 而不是 bundle：一个新建的 `DSH_HOME` 没有默认 preset，所以默认组装只带 `md2img`（我们装的）与 `working_directory`（DSH 内置）。

两件事同时成立：

1. 代码在 `setup` 里枚举全局层、一次 `ctx.tools.restrict({ deny: 全局层 − 白名单 })`：工具齐全的部署里整个全局层都被禁掉，诊断行 `super cannot use: …` 把禁掉的名字全列出来。白名单是 `SUPERVISOR_ALLOW`，默认空——router 的工具就是它 preset 的装配。
2. 在瘦 profile 里，Super 本来就没有干活工具——边界是「空真」，而不是「假空」。

## 本轮补齐的清单（对应计划缺口）

| 缺口 | 落点 |
|---|---|
| Super 侧能力边界 | `SUPERVISOR_ALLOW`（默认空）+ 在 `setup` 内一次 `ctx.tools.restrict({deny})`，集合来自当刻的全局层；不可用时只告警不阻拦启动 |
| 发信目标 | `Orchestrator.addressable()`：见过的会话 ∪ `listen` 名单里写全了地址的条目。`findThread` 搜索它，拒绝提示也列它——一张表。`sendTargets` 已删除：两张平行表一配就错配，且它列出的目标当时根本解析不出来 |
| `adminOnlyGroups` | `gate.maySpeak()`：仅群 owner/admin 或配置里的 owner 能唤醒；与实际 store 覆盖合并 |
| `persona` / `botName` 可配置 | `Config.persona` 默认为内置人设全文，`Config.botName` 默认为「十一灵」；人设里的 `{{name}}` 与信道说明、做梦 / 印象进程的提示词都取同一个名字 |
| 启动恢复 | `Orchestrator.recover()` + `Dispatcher.retry()`：按票据里保存的原任务文本重新派发（worker 是 activation，活不过进程） |
| 票据持久化 | `BoardPersistence`（`super110_ticket` / `super110_group` 两个域，写链串行，失败只告警）；没有 storage domain 时退化为内存 |
| 待答问题注入情境 | `situationalContext()` 有「卡在等人回答」段，但 `report.questioned` **至今没有写入点**（工人没有回报工具，见陷阱 57），所以这段永远不会触发 |
| 服务契约方法 | `listTickets/getTicket/cancelTicket/retryTicket/stageOf/groupPolicy/setGroupPolicy/currentAttachments` |
| 契约测试套件 | `packages/core/src/testing/contract.ts` 导出 `describeSourceContract` / `describeToolContract`，并自证「会拒绝坏实现」 |
| 打断 e2e 的 worker 半边 | `packages/core/tests/interrupt.spec.ts`：人插话 → turn 被 cancel、**worker 的 signal 仍未 abort**、worker 完成、结果进票据、`dispose` 次数为 0 |
| panel 三块 + SSE | `packages/panel`：REST + 内容不变不重发的 SSE；界面只有一套（React，走 `dsh.client` 挂进 shell 侧栏），手写的那套 `page.ts` 已删——它长年停在「三栏平铺所有票」，没有二级票据页也没有删除控件，`GET /super110` 于是展示了一个更旧的产品 |
| 两个预设都是 PTC | `super110-router` 与 `super110-worker` 都挂 `dsh-tool-executor-ptc`；真机 GUI 会话头部显示 `Super-110 Router`，Super 在 PTC 下调 `super110_status` 拿到了真实票据；worker 在 PTC 下用 pwsh 查到 Node v26.8.1 |
| client 半包 `sidebar.panellist` | `src/client/` → tsdown 打包成 `lib/client.js`（9.4 kB，CJS + `window.__ModuleLoader__` 封装）；真机 GUI 里侧边栏出现「十一灵」入口，点开是票据页（见下「真机证据」第 7 行） |
| md2img 内联 marked / katex / mermaid | 生成 HTML 时就渲染公式；mermaid 按需内联 5.4 MB bundle，8 s 超时**降级成代码块**而不是整卡失败；真浏览器实测**零网络请求** |
| OneBot 反向 WS + 文件出站 + mock 断言 | `src/reverse.ts`（node:http 手写最小 RFC6455，Bearer 校验，无 `ws` 依赖）、file 段、`expectAction/waitForAction` |
| 附件区分图片与文件 | `OutboundAttachment` + `attachmentOf(path)`：按扩展名判断，工具侧仍是路径字符串 |
| 召回（`session_search` 等 5 个工具） | 装 `@deepseek-ai/dsh-session-query` + `-sqlite` + `tool-session-query`，并在 profile 里用 `- insert:` 新增行。真机工具面已出现 `session_search / session_event_search / session_trace / session_event_trace / session_event_read` |
| 压缩与 spill | 用现成的：`dsh-compaction-basic`（默认 bundle 启用）+ `dsh-output-retention`。`dsh-spill-policy` 在 0.2.3-alpha.3 里不存在，plan 的包名是记错了 |

## 回话发到哪个群：默认目标跟着唤醒走

Super 一个会话承载所有群，所以「回给谁」不能靠猜。默认值只有一个来源：**这一轮是为哪个会话被叫起来的**（`Orchestrator.turnThread`）。入站消息带着自己的会话，下属完工的 notice 带着票所属的会话，面板戳什么都不带。

| 这一轮怎么来的 | 还有别的会话在等回话吗 | 省略 `to` 的行为 |
|---|---|---|
| 某个会话的消息叫起来的 | 没有 | 发给它 |
| 下属完工的 notice，票只属于一个会话 | 没有 | 发给它 |
| notice 跨多个会话 / 面板戳 / 主题 | — | **拒绝**（`no-thread`），列出能发的地址 |
| 上面任一种 | 有 | **拒绝**（`ambiguous-target`），列出本轮来源与全部等待者，让人点名 |

**2026-11-18：「老是发错群」——默认目标盯的是队列，不是这一轮。** 旧规则是「唯一在等回话的那个会话」。它把两件不同的事当成一件：谁欠着答复，和这一轮在说谁。A 群的活派下去了、A 还欠着答复，B 群这时问了句话；A 的票完工，notice 进来，模型省略 `to` ——「唯一等待者」只有 B，于是 A 的完工汇报落进了 B，而那条是 conclusion，B 还被从欠账里划掉：问过的那个群没等到答复，干完的那个群也没收到结果。修法不是再挑一遍，而是让默认值有出处：唤醒自带会话，省略 `to` 只在这个会话上成立，只要还有别人在等就必须点名。

**2026-11-19：「还是发错群」——兜底把模型的正文当成群发内容。** 上一节修完当天早上又错发一次，是另一条路：主人让「查下他最近 3.8 flash 模型响应渠道私聊发我」，模型做得很对——三条结论全部 `to=private:10001`——然后又在正文里写了一句「查完了，私聊发你了：那个号（站点 uid 240）近 24 小时 157 次……」。这句话没有走工具，于是 turn 结束时会话仍在等，`watchForSilence` 的兜底把它当作「模型忘了出口」的遗言，**发进了那个群**，渠道名和数字全部曝光。它在 07:59 自己翻群历史发现，撤回了其中两条，第三条撤回接口超时。

先收到的一版修法是「本轮已有 conclusion 就不再兜底」，当天下午换成更彻底的一条：**兜底不再替模型说话，改成提醒模型自己判断**。理由是这个猜测本身没有正确答案可言——「这句散文是不是想说给人听」只有模型知道，而这个循环不知道。删掉之后的行为：

| turn 结束时 | 发生什么 |
|---|---|
| 本轮用过 `super110_reply`（发去哪都算） | 什么也不做 |
| 本轮一条都没发，且那个会话还欠答复 | 往 resident 会话注入一条 notice，列出所有还在等的会话与它们的 `reply_to` 全地址，让模型自己决定回不回 |
| 本轮一条都没发，会话已经答过 | 什么也不做 |

**只有入站消息唤醒才会武装这个检查**，注入的提醒不算——否则「提醒 → 模型仍不发 → 再提醒」就是一个死循环。`lastAssistantText()` 随之删除：没有任何调用方了。

**这条路径此前没有任何测试覆盖**：测试 harness 的 agent 从不提供 `whenIdle`，旧实现在测试里从第一行就 return 了。新文件 `packages/core/tests/unanswered-turn.spec.ts` 补上 harness 与四条用例，其中「提醒本身不再武装自己」那条锁的是上面那个死循环。

同一条改动的另一半是候选与 hint 的一致性：入站报文的 `reply_to` 以前写成 `channel:channel_id`（`persona.ts` 里还写着「这是唯一一处猜错就发错群的地方」），而工具的候选列表印的是四段全地址——同一个字段两种格式，短的那种还恰好能解析成功。现在两边都只写四段全地址；`findThread` 对 `group:100` 和裸 id 这类短地址**只在唯一命中时**才算地址，两处同号一律 `unknown-target`（一个 QQ 群号可以正好是别人的 Telegram 私聊 id）。


**2026-11-16 的事故与修法**：第三态原本是「发给最后说话的那个会话」，理由是「从面板戳它总得回个地方」。实测把它变成了事故：部署验证时从面板发了两句测试指令，答案被投进了**两个真实群**（憨憨的猫窝、小明的科研猫咖 - 1群，共四条）——每个 turn 的「最后说话的会话」都是当时刚冒过一句的那个群，其中一个还是陌生人的群。没有任何地方在等那一轮，答复就不该落到任何会话里。`currentReplyThread()` 现在零等待直接返回 `undefined`，`super110_reply` 回 `no-thread` 并列出能发的目标；要主动发到别处必须点名。
每条入站消息都带 `reply_to="source:instance:channel:channel_id"` 全地址，模型直接抄进 `to`。`progress` 不清账（「还在查」不算回答），只有 `conclusion` 才把一个会话从待回复里移走。`to` 指向一个它没见过的会话时返回 `unknown-target`，**绝不回落到最新那条**。

## 一处与计划的诚实偏差：`super110_wait`

计划 §5.1.4 说「不自建 wait 工具，复用 `dsh-tool-jobs` 的 `job_output(wait)`」。但瘦 profile 里**根本没有 jobs 工具**，于是「等下属干完」只能靠轮询或等下一条消息——这正好是用户明确要避免的体验。

所以自建了 `super110_wait`：阻塞到票据出结果或超时（默认 30 s，上限 600 s），受 `exec.signal` 约束，超时也返回最新状态而不是挂死。`packages/core/tests/wait-tool.spec.ts` 8 项覆盖。

## 仍需人工的一步

在群 `20001` 里 @ 一下机器人（或私聊 `10001`），说一句需要动手的话，例如「查一下 DSH 是什么」，然后看 `http://127.0.0.1:3100/super110` 上的票据。预期：

1. 机器人在群里先回一句（`super110_reply` 的 progress 或 conclusion）；
2. 面板出现一张票据，`working` 栏；
3. worker 完成后票据进 `waiting`（stage `person/review`），机器人再回一句结论——**结论发出即关闭该票**（`by: 'super'`），不等人工按按钮。

## 一个需要知情的权衡：未监听群的消息也会流经进程

闸门在 core，不在 source。这意味着机器人在全部 21 个群里的消息都会经过本进程：被解码、归一化、判定 `not-listening`、丢弃。**不落库、不进模型、不入历史**，但它确实经过内存。

选择这个位置的理由是策略只能有一处：两个 source 各自发明白名单，就是「机器人为什么在这个群说话了」这类事故的来源。

如果部署对这一点敏感，正确的做法是**在 OneBot 实现侧就不让它进这些群**（少拉群），而不是在 source 里再抄一份白名单。

## 阶段完成度

Phase 0 / 0.5 / 1 / 2 / 3 / 4 / 5 / 6 / 7 / 8 **全部完成**；本轮把 §5.1.8 的能力边界、§5.1.6 的启动恢复、§5.3 的面板包、§6 的持久化、§9 的契约套件与打断 e2e 一并补上。

## 可复跑的验证脚本

| 脚本 | 用途 | 无凭据时 |
|---|---|---|
| `scripts/verify-gateway.mjs` | 网关四项能力（流式 usage / tool calling / json_schema / `off → reasoning_tokens=0`） | `SKIP` + exit 0 |
| `scripts/verify-md2img.mjs` | 真实 Chromium 渲染一张卡片到 `tmp-md2img/`；`--smoke` 用 `scripts/fixtures/card-smoke.md` | — |
| `scripts/verify-onebot-send.mjs` | 经真实 OneBot 发一条消息（`--group` / `--user` 必填，绝不猜目标） | 无 endpoint 或无目标时 `SKIP` + exit 0 |
| `scripts/dev-run.mjs` | 用 `.dsh-dev` 的 `refs:` 注入环境变量后启动 dev 实例，密钥不进 shell 历史 | — |
| `scripts/dev-link.mjs` | 把全部包链进一个 profile | — |

## 陷阱清单

1. **派活的 signal 是 ticket 自己的 `AbortController`**，绝不传 `exec.signal`。
2. **新增包必须同时进根 `tsconfig.json` references 与 `tsconfig.base.json` paths**，否则 typecheck 有盲区（真实发生过）。
3. **包 tsconfig 清空 `paths`** + 声明 `references`；base paths 只服务 vitest。
4. **`@deepseek-ai/*` 版本钉到 `dsh --version`**。
5. **`dsh plugin add` 被 `allowBuilds` 拦下是「半装」**。
6. **`SourceHost` 只上报不发送**；发送是 `Source.deliver`。
7. **`ThreadRef` 带 source/instance**，`threadKey` 含源身份。
8. **人设照抄 chat110，`SEND_RULES` 必须重写**。
9. **主人 uid 走 `owners` 配置**。
10. **`Service` 子类构造需真实 cordis Context**；核心逻辑放 `Orchestrator`。
11. **dev 实例必须用独立 `DSH_HOME`**（`.dsh-dev/`）。
12. **`workspaceRegistry.create` 不建目录**。
13. **访问未 inject 的服务用 `ctx.get(name)`**：`ctx.webServer` 会抛，且连带 `apply` 失败。
14. **`ctx.get` 可能拿不到晚启动的服务**；重试要在卸载时停掉。
15. **`SubagentStartRequest` 里没有 `signal`**，signal 在 activation spec 顶层。
16. **`defineTool` 的 execute 返回 `JsonValue`**，`Record<string, unknown>` 需要断言。
17. **`apply` 里任何抛错都会让整个插件不激活**；可选功能一律自己 try/catch。
18. **测试里的 fake socket 必须真的把 `readyState` 置 1**，否则 client 静默不发请求。
19. **日志级别不能用 `if (error) … else if (warn) …`**：info 会被静默吞掉，而「为什么没回复」的答案几乎总是在 info 里。这条坑犯了两次。
20. **验证脚本里的 markdown 要放进 fixture 文件**：任何模板 / shell / 占位符转义层都会在反引号和换行上出错，而错误表现为「渲染器坏了」的假象。
21. **SnowLuma 不回推机器人自身发出的消息**：不能用「自己发一条」验证入站。
22. **DSH 的工具来自 agent preset，不是 bundle**：新建 `DSH_HOME` 的默认组装可能只有一两个工具，所以「禁掉 bash」在瘦部署里是空真。用 `tools.getAll()` 把实际可见工具打出来，别猜。
23. **`tools.restrict()` 只能在同一 scope 里调用**（agent 的 `setup`），且保留入口 `run_code` 不能出现在 deny/allow 里——调用前把它从名单剔除；restriction 本身是继承工具的白名单/黑名单，不是 preset 装配的替代品。
24. **`defineTool` 会把 parameters 编译成 JSON Schema**：契约测试要断言编译后的形态（`type: object` 与 `properties`），不是作者写的简写。
25. **profile 的 config 块是整体替换**：给 Config 加字段后，旧 profile patch 里的那一行会让新字段变成 `undefined`——代码要 `?? []` 兜住，不能靠「schema 会有默认值」的假设。
26. **`tsc -b` 是增量的，但 dsh 加载的是 `lib/`**：改完源码不重建就重启，等于跑旧代码（诊断行不出现就是最明显的证据）。
27. **杀 Windows 上的 dev 实例别用 `Get-CimInstance Win32_Process`**：会连带把 pwsh 的 job runner 打崩（exit 4294967295）。用 `Get-NetTCPConnection -LocalPort <port>` 取 PID 再 `Stop-Process`。
28. **长跑实例用 `Start-Process -WindowStyle Hidden`**：走 pwsh 后台 job 的话，job 一被 kill，子进程与 runner 一起没。
29. **profile patch 顶层 `- id:` 只能覆写已存在的行，新增插件必须 `- insert:`**：写成顶层行会被静默忽略——包装了、配置写了、插件就是不加载。这一条让我误判「DSH 没有 session-query」。
30. **subagent 的 `cwd` 必须自己建**：`startActivation({ cwd })` 的目录由 session 边界校验为「存在的绝对目录」，不建就是 `working-directory: directory does not exist`，而且失败发生在 worker 启动之前——票据上只剩一条 failed，看不出是目录问题。**第一次真机派活就踩了这个**（工单 tk-1 / tk-2 各一次）。
31. **preset 提供的工具在 `setup` 里查不到**：`installTools(agentCtx)` 跑的时候 preset 世界还在组装，`tools.getAll()` 只能看到全局层。同理 `tools.restrict` 只认**全局**工具名，preset 挂的 agent 级工具禁不掉——所以 PTC/预设化之后，**边界必须由预设内容决定**（`tool-fs` 的 `write:false`），restrict 只当全局兜底。
32. **preset 里列插件就得给 required config**：`dsh-tool-fs-search` 的 `sampleOverCapGlobResults` 没有默认值，漏了就 `invalid config`，worker 直接起不来（票据上只有一条 "worker failed to start"）。
33. **从 bundles 里挪走一个包，必须留在 dependencies 里**：把 md2img 改成「由预设挂载、不进 bundles」之后，若同时删掉 profile 的 dependency，preset 就解析不到包名。bundles 决定「谁是全局世界」，dependencies 决定「包在不在 node_modules」。
34. **PTC 需要 `ctx.ptcRuntime`**：stock base bundle 提供；缺了不是降级，是**启动直接失败**。
35. **`packages/*/src` 里会有编译脏产物，且它们会遮蔽源码**：一次没有 `outDir` 的 `tsc` 把 42 个 `.js`/`.d.ts` 吐在了源码旁边，之后 vitest 解析 `@super110/core` → `src/index.js`（旧产物）而不是 `src/index.ts`，**测试一直在跑旧代码**。症状是「源码明明改了、测试还是老行为」。修法：删掉它们，并在 `.gitignore` 里挡住。
36. **心跳不能当 liveness**：worker 没有任何进度通道，`heartbeatAt` 只在它报告时更新，而正在干活的 worker 天生沉默。按「60 s 没报告」去 `interrupt`，**杀的是真在干活的活**：实测一个需要三分钟的研究任务在 60 秒被中断两次，报错是 `worker stopped with "aborted"`，看起来像 worker 崩了。现在沉默只记一条 note，杀 worker 只由墙钟（10 min）决定。
37. **会话被归档 = 机器人静默哑掉**：DSH 的 `archived-session-gate` 在 `agent/pre-step` 直接 reject，turn 立刻以 `blocked` 结束——**不发请求、不打日志、不报错**。人从 WebUI 归档任意会话都算合法操作，归档到 resident 会话就成了「连着、在线、一个字都不回」。证据在 session 记录里：消息进来 → `turn/start` → 50 ms 后 `turn/end {kind:"blocked"}`，一个 step 都没有；`.dsh-dev/storages/workspace.json` 的 `archivedSessionIds` 里有 `super110-super`。修法：`SuperSession.ensure()` 每次唤醒前查归档集，命中就 `workspaceRegistry.unarchiveSession()` + warn 一行。**这条坑值半小时**：OneBot 明明 ESTABLISHED、3001 明明通、token 明明对。
38. **storage domain 的 `global` schema 不接受 null**：`defineDomain` 直接拒——`null is the medium's "never written" sentinel, so a stored null could not round-trip`。所以「有没有配置过」不能靠 nullable 表达，必须显式建模成一个字段（`super110_listen` 的 `configured`）。否则「没人配过」和「配成空列表」会塌成同一种状态，前者会让部署种子失效、后者才是真的全部静音。
39. **原生 HMR 能用，但要三件事同时到位**（前两版结论都错了，这次是实测到的）：改完 `pnpm run build` 之后插件**原地热替换**，进程不重启（pid 不变、`dsh web:` 的 token 不变），插件自己再 apply 一次。缺任何一条就**静默无反应**（没有报错、没有日志）：
    (a) **`--expose-internals`**：`@deepseek-ai/dsh-hmr` 构造函数里 `if (!this.ctx.loader.internal) throw`。缺这个 flag 服务根本没构造出来，而 profile 里那一行**照旧存在**（`configEditor` 列的是配置，不看 fiber 状态）。`scripts/dev-run.mjs` 已带上。
    (b) **`root` 要写真实目录**：它是 chokidar 5 的路径参数，**不支持 glob**，`packages/*/lib` 是字面路径，一个都不匹配、也不报错。
    (c) **`ignored` 里的默认 `**/.*` 会把 profile 之外的模块全吃掉**（这条是真凶，藏得最深）：DSH 的实现是 `ignored: path => picomatch(ignored)(relative(baseDir, path))`，而 `baseDir` 是 **profile 目录**。link 进 profile 的仓库包算出来的相对路径是 `../../../packages/core/lib/index.js`，第一段 `..` 以点开头，正好命中 `**/.*` —— chokidar 认为那是隐藏目录，文件变了它一声不响。覆盖成 `ignored: ['**/node_modules', 'cache', 'data']` 之后立刻生效。
    ```yaml
    - id: hmr
      config:
        root: [ 'D:/Projects/Super-110/packages' ]
        ignored: [ '**/node_modules', 'cache', 'data' ]
    ```
    另有两个操作面的坑：**这两行只在进程启动时读**，改完要重启一次；**别在线改 `- id: hmr` 这一行**（改它会重载 HMR 自身，`appReady.onReady` 不再回调，`applicationReady` 永久 pending，此后所有变更被静默丢弃）。`applicationReady` 还要等 Web 应用就绪——只用 curl 打 API 不算，得真的打开页面。判定「是不是热替换」只看两样：pid 不变 + `dsh web:` 从头到尾只有一条。
    (a) **HMR 服务需要 Node 的 `--expose-internals`**：`@deepseek-ai/dsh-hmr` 构造函数里 `if (!this.ctx.loader.internal) throw`。缺这个 flag 服务根本没构造出来，而 profile 里那一行**照旧存在**（`configEditor` 列的是一行配置，不看 fiber 状态），于是一切看起来正常、实际上没有任何东西在监听。`scripts/dev-run.mjs` 现在显式带上这个 flag。
    (b) **`root` 是 chokidar 5 的路径，不支持 glob**：`packages/*/lib` 被当成字面路径，一个都不匹配、不报错，watcher 永远不就绪。要写真实目录（`D:/Projects/Super-110/packages`）。
    (c) 即便 `root` 指向真实目录、且 `hmr.applicationReady` 实测已为 `true`，`tsc -b` 之后插件**仍然不会重新 apply**：文件变更被归到 `hmr/change` 事件（`packages/boot/hmr/src/index.ts:465`），而真正的模块替换只对 `profileRoots(profile.dir)` 之内的模块做。打进 profile `node_modules` 的仓库包不在那个集合里。诊断证据：`ctx.get('hmr')` 存在、`applicationReady === true`、pid 与 `dsh web:` token 全程不变、探针日志不出现、`hmr/change` 也没打到插件。
    **结论**：改完 `pnpm run build` 之后重启一次。`root` 那一行只在进程启动时读，别在线改它（改它会重载 HMR 自身，`appReady.onReady` 不再回调，之后所有变更静默丢弃）。
40. **设置页的一行由它的「包」标识，不是由它的配置标识**：插件清单走 `metaOf(entry.options.name, base)`，标题和描述读的是**包目录**的 `locale/<lang>.json`。所以两个 preset 挂在同一个 `@deepseek-ai/dsh-agent-preset` 上时，无论 `config.id`/`name` 写什么，两张卡片都显示 dsh 的通用名。想让它显示自己的名字只有一个办法：拥有那个 row —— `@super110/preset` 包（`Symbol.for("cordis.group")` 是全局符号，所以它 import 到的 `EntryGroup.key` 版本和宿主不同也照样生效）。

41. **`ctx.settings.describe()` 只认 `volatile()` 字段**：`packages/settings/settings/src/schema.ts` 的 `volatileForm()` 对一个没有任何 `.volatile()` 字段的 entry 直接返回 `undefined`，**整行不出现在 describe 里**——所以「用 `ctx.settings` 给插件做设置页」对普通配置天生不通，写回时也会被 `Config field "x" is not volatile` 拒绝。volatile 在 DSH 里的语义是「改了不重挂插件，只更新引用并发 `loader/volatile-update`」，而 Super-110 的字段必须重挂才生效（白名单、模型、超时都是构造期读的）。**正解是 `ctx.configEditor`**：`entries()` / `configuration()` 读、`edit(entry, current => next)` 写——它自己做 `fiber.resolveConfig(next)`（该行 schema 校验）、文件锁、原子写 profile 的 `cordis.patch.yml`，再 `reconcileProfilePatches(..., [id])` 触发那一行重载。于是「配置存在 cordis.patch.yml 里」是免费的，重载也免费，代价是保存时那个插件重启一次（会话持久化，不丢历史）。
42. **secret 字段要「读时遮蔽、写时剔除」两头做**：走 configEditor 读到的是**明文 raw 配置**（比如 OneBot 的 `token`）。只做读时遮蔽（`meta.role === 'secret'` → `********`）会让表单把掩码原样提交回去，一次「只改 maxWorkers」的保存就把真 token 覆盖成 `********`。写路径必须把「落在 secret 路径且值等于掩码」的项整个删掉（没动过 = 没提交），只有值变了（人真重打了）才写。两条都要有测试，且断言**响应字节里 grep 不到明文**、**fake 文档里的 token 没变**。
43. **设置页只显示被认领的行**：一个真实 profile 有 **107 个**插件行。让「未认领的行自动成区」的结果是左栏滚出一百多项、真正要改的五项被埋掉。分区是 slot：包在自己 `apply` 里 `ctx.get('super110Settings', false)` 拿注册表、`register({id, title, order, entries})`；注册表随 panel 实例存在，所以面板不在就没有这一页，插件也不该硬依赖它。
44. **模型不要自己再存一份**：DSH 已经有 `ctx.agentDefaultModel`（`agent-default-model` 行：`{provider, model, reasoningEffort}`），并且 `agents.create/resume` 在 `agentOptions` 不给 provider/model 时就自动用它。Super-110 因此**删掉了自己的 `llmProvider`/`llmModel`/`superReasoningEffort`**，`agentOptions` 只留 `maxTokens`——「机器人用的哪个模型」于是只有一个答案，且那个答案就在设置页的「模型」分区里。worker 继承父 agent 的路由，只有 `workerReasoningEffort` 是我们自己的（通过 activation spec 的 `agentOptions.reasoningEffort` 传给 subagent）。
45. **权限是一条带等级的栅栏，不是散落的布尔判断**：`packages/core/src/permission` 是 koishi 那套「角色等级 + 能力名」的纯函数（`guest < member < admin < owner`、五个 capability、默认策略表 + `permissionPolicy` 覆盖 + `adminOnlyGroups` 抬门槛 + 未知能力 fail-closed）。`gate.ts` 的 `maySpeak` 只是它的一层皮。要点：**未知 capability 连 owner 也拒**（那是答不了，不是大概没事）；群级规则不能被宽松 override 打洞（`max(override, adminOnly)`）。
46. **插件页面必须自己滚，否则下半页不存在**：shell 的 `.centerCol`/`.mainPanel` 是 `display:flex; flex-direction:column` + `overflow:hidden`（`packages/client/ui-layout/src/client/AppFrame.module.css`）——它把主区域的完整高度交给插件页面，并且**自己一个像素也不滚**。所以页面根节点要 `height:100%; min-height:0` 并自带滚动容器（`min-height:0; overflow-y:auto`），官方整页（`ui-plugin-manager` 的 `.page` / `.pageBody`）就是这个形状。`min-height:0` 不是可选的：flex/grid 子项默认 `min-height:auto`，不给它 0 就不肯收缩，`overflow` 于是永远撑不出效果。同一份改动的另一半是**保存按钮吸顶**——一行 24 个字段比视口长，按钮留在底部等于「改完还得滑过所有没改的东西才能存」。
47. **一个字段要两个字符串槽位，不是一个**：Schemastery 的 `description` 是**名字**，`comment` 是名字下面那句（`Meta` 里两个字段都有，`toJSON()` 都会带上）。把括号说明塞进 `description`（`状态目录（留空用 DSH_HOME/super110）`）的失败方式很具体：它既不是标签也不是句子，24 个字段排下来就是一片括号。**类型不用额外声明**，从 schema 直接推得出来：`number`/`boolean`/`union(字面量)`→枚举/`array(string)`→列表/`dict(string)`→键值/`role('secret')`→密钥/`role('multiline')`→多行，再把 `min`/`max` 拼成 `1–16`。于是「这是什么值」在聚焦之前就有答案。
48. **分组是视图的事，不要改 Config 的结构**：把 24 个平铺字段改成嵌套 `Schema.object` 只在页面上换来几个小标题，代价是 **439 处引用、33 个文件**（含一大批 fake config 的测试）全部要改成 `config.limits.maxWorkers`。改成 `SettingsSection.groups`（`{row, title, fields[]}`）：由认领分区的包声明，服务端原样透传，客户端 `splitIntoGroups` 切开。两条兜底让手写清单不会变成陷阱——**没被任何块列出的字段落到末尾的无标题块**（新加的字段不会消失）、**字段全没了的块不画**（不留空标题）；再加一条防漂移测试：分组表里的字段名与 core schema 的字段名两个方向都相等，改了名而清单没跟就红。
49. **一个分区就是一个包的行，不是部署方手写的桶**：「机器人」曾经把 `super110-core` 和 `super110-onebot` 两张卡塞进同一个分区，理由是「它们都是机器人」。后果是左栏三项里有一项装着两个包，点进去还得自己分辨哪个字段属于谁——而每个包本来就最清楚自己有哪些字段、该怎么分组。改成每个包在 `apply` 里 `claimSettingsSection(ctx, {id, title, order, entries, groups})` 之后，panel 只剩「模型」（宿主自己的 `agent-default-model` 行）和「面板」两项，加一个包不再需要编辑 panel。
    两条配套纪律：**认领要放在 `apply` 的早退之前**——OneBot 没填 endpoint 时直接 `return`，而那一刻恰恰是最需要打开设置页把它填上的时候；**一个分区只有一行时不画卡片标题**——左栏已经写了那一行叫什么，卡头再写一遍是同一层信息说两次（「模型」分区里卡头叫「模型」、第一个字段也叫「模型」就是这种），行名留在保存按钮的 `aria-label` 上。
50. **认领要 `ctx.inject`，不能 `ctx.get` 读一次**：`get('super110Settings', false)` 在 `apply` 里只读一次，于是分区出不出现取决于 profile 的行序——panel 排在后面就被静默丢掉，没有任何报错。`ctx.inject(['super110Settings'], scope => …)` 是声明式依赖：面板起来时回调、面板走了回调里的 disposer 跑，与顺序无关。测试用一个假 `inject`（依赖齐了就回调，否则排队，`mountPanel()` 手动放行）就能覆盖「panel 后加载」这条路径。
51. **HMR 不换已经 `provide` 出去的 service**（现象，根因未查）：热替换 panel 之后 `GET /api/settings` 同时返回旧的 `bot` 分区和新的 `core` 分区——旧实例的 registry 仍在被服务，新 core 的认领也写进了那个旧 registry；重启后一切正常。所以**动「谁 provide 什么」这类结构性改动别指望热替换**，`pnpm run check` 之后重启一次再验收；纯字段、文案、样式的改动热替换是可靠的（实测 pid 不变、`dsh web:` 全程一条）。
52. **名单属于配置，不属于存储**：`listenGroups`/`listenPrivate`/`adminOnlyGroups` 曾经在 `super110_listen` 存储域里存第二份，于是「谁能让机器人说话」有两个答案，第一个只写一边的人就开始怀疑人生。storage 只留票据（`super110_ticket`）；群策略的唯一真相是 profile patch，改它走设置页。运行时没有任何 setter——`groupPolicy()` 是只读的。
53. **干活纪律进系统提示词，不进任务文本**：工人的任务文本（`buildWorkerTask`）里原本写着「结论先行，给出关键数据与来源依据，自包含、结构清晰」，而实测的产出是：一句 `echo hello-super110` 换来一篇带粗体和代码块的报告，一次 `node --version` 换来三项元信息（工作目录、沙箱模式、有没有 escalation）。这不是工人坏，而是**整条链上只有人说「要做这些」，没人说「别多做」**——任务文本讲的是这一单要什么，工人于是把「全面」当成默认美德。修法分两半：(a) 纪律写进系统提示词（`@super110/worker-prompt`，order 850，在 `PTC_ONLY` 之后、工具手册之前）——它是工人的属性而不是某一单的属性，而且系统提示词每条消息都在，任务文本只出现在第一条；(b) 删掉任务文本里那句催长的措辞，两份要求方向相反时，工人只会听更长的那个。后来发现同一个道理对**成本**也成立：3 条【交付要求】本来贴在每张票的任务文本末尾，而每次派单都是全新会话，任务消息里的固定句子命中不了 prompt 缓存，每次都得重新 prefill、还把首 token 往后推。纪律和交付格式都是**工人的属性**，不是这一单的属性——判断标准很简单：这句话对两张不同的票是否逐字相同，相同就属于系统提示词。
54. **预设里的行只从 profile 的 node_modules 解析**：`@super110/worker-prompt` 加进 core 的 bundle patch、加进 `@super110/bundle` 的 dependencies、`pnpm install` 与 `tsc -b` 全绿——然后它的 `apply` 一次都没跑，**而且没有任何日志**。preset 的 mount 在 profile 的解析根上 import 每一行，包不在 profile 的 `dependencies` 里就 import 失败 → `mountPreset` throw → 整个 `super110-worker` 变 broken（之后每一次派单一起失败），而 `logger.warn` 不进 stdout。判定用一个便宜的三态探针（这次实测踩的是下面第二种）：在包的**模块顶层**和 `apply` 里各放一行 `console.log`——只有顶层打印 = import 到了但 inject 没满足（pending）；两行都不打印 = 包根本没加载（缺依赖）；两行都打印 = 真的激活了。修法是把包 `link:` 进 profile 的 `dependencies`，**不要**加进 `dsh.profile.bundles`（那会让它成为全局世界的一份，Super 和操作员自己的会话也会读到「只做被要求的那一件」）。与第 33 条同源：bundles 决定谁是全局世界，dependencies 决定包在不在 node_modules——预设里用的包两处都不进 bundles，但必须在 dependencies。
55. **看板上「已结束」是真话但没有用**：stage 只说明票停了，不说明它停得好不好——七张结束的票肩并肩写着「已结束」，人还是得逐张读报告才知道哪张成了。状态胶囊在结束之后改用最后一次报告的 kind（`ready`/`failed`/`dropped` → 就绪/失败/放弃），只有进行中才说阶段。同一条经验的另外两面：**一票一卡**（挤在同一列表里，目标、来源、结果抢一行，结果永远输），**操作按钮 hover 才出现**（每张票养两个按钮，比它上面那行结论更响）——但键盘 `:focus-within` 和 `@media (hover: none)` 都要能把按钮拿回来，只认鼠标的隐藏交互等于删功能。
58. **一套面板只能有一个渲染**：`packages/panel` 曾同时有 `page.ts`（手写 HTML + 内联 CSS + 原生 DOM）和 `client/PanelPage.tsx`（React，走 `dsh.client` 挂进 shell）。两边都活着：侧栏点开是 React 的，直接开 `GET /super110` 是手写的。改一边另一边的界面就旧一版，到最后一屏 16 张票铺开、没有计数、没有删除按钮，却还是「能用」的样子——比坏掉更难发现。删掉手写那套，`/super110` 只留一句话指向侧栏。判据：如果两个东西都能渲染同一份数据，其中一个迟早不再是你以为的那个。
56. **看板放不下「所有东西」**：一票一卡解决了「结果被挤没」，但七张票一屏放不完，看板于是又变成一张长列表——而看板要回答的只是「现在有没有要我处理的事」。所以看板只留**一张**票：等人 → 正在 → 最近结束，列表本身就是这个顺序，因此「第一张」就是全部规则。整卡可点进二级列表；列表是单列全宽、不带右栏，报告挤在 300px 的上下文列里就不叫报告了。入口提示只有 `7 ›` 两个字符——数字说明还有几条，箭头说明能点——但它随 hover 变亮：一张会动的卡不等于一张看得出来能点的卡。
59. **挂在 preset 里的工具，不能又在 bundle 顶层挂一份**：`tool-md2img` 曾在预设和 bundle 顶层各挂一次，于是有两份实例——preset 装配决定「谁看得见」，bundle 顶层那行决定「配置存在哪」。设置页编辑的是顶层那份（它有 schema、有 revision），router 实际执行的却是 preset 那份（跑 schema 默认值）。改宽度、换 endpoint，全都静默不生效。

    更哑的是日志：`super cannot use: md2img` 看着像「router 用不了 md2img」，其实 `tools.restrict` 的 deny 只作用于**全局层**——`view()` 里本 scope 自己注册的工具无条件可见（`own.tools` 那一支根本不走 `admits`），router 一直用的是 preset 那份。**诊断和真 bug 完全是两件事**：日志说 A 坏了，A 没坏，坏的是 B（配置改不动），而 B 一声不响。

    现在 md2img 是本仓的一个顶层行、`generate_image` 是图片插件自己的全局注册，都不在预设里。router 只通过 `SUPERVISOR_ALLOW` 拿 md2img（呈现是回话的形态，不是派出去的活）；`generate_image` 留在 deny 里——画图是活，走派单。worker 两个都从全局层白捡。教训是通用的：**一个包如果有 settings 分区，它的行 id 就是它的配置地址，那个 id 只能有一个实例**。

57. **两条平行的白名单必然错配，而且错配时一声不响**：`sendTargets` 和 `listenGroups` 表达同一件事。dev 配置里前者 2 条、后者 2 个群，其中 `20002` 落了单——机器人听得见、回不了。更糟的是 `findThread` 只认「这个进程见过的会话」，所以 `sendTargets` 自己列出的 `group:20001` 和 `private:10001` **也解析不出来**（`unknown-target`），白名单等于不存在；模型被「可用的」（未答会话）和「允许的」（白名单）两张互不一致的清单来回打，试了 4 次后放弃，把话写进了助手正文——而正文从不发送。现在只有一张表：`Orchestrator.addressable()` = 见过的会话 ∪ `listen` 名单里写全了地址的条目，`findThread` 与拒绝提示共用它，配置里的私聊没聊过也能发（前提是名单写的是完整地址，见第 60 条）。附带两条：`explain()` 那句「换一个 to，或者只在这里说」是**谎言**（`tools/reply.ts` 的模块注释写着助手正文从不发送），已删；发送成功现在打一行 `sent conclusion to …`——之前成功是完全静默的，这才是「日志零报错」和「人一条没收到」能同时成立的原因。工人没有回报工具这条同样在这里记一笔：`questioned` 字段有定义、有读取、**没有写入点**。

60. **一张名单胜过多张名单，代价是「猜」必须换成「写清楚」**：`listenGroups` / `listenPrivate` / `listenIssues` 曾按会话种类分三张表。三张表是同一个问题的三个副本——「这个会话是不是我的」——而这个问题跟种类无关。后果是每来一种新的会话形态就要加一个配置字段，`chat` 那一档干脆没有字段可进，永远进不了名单。合成一张 `listen` 之后条目本身就是会话地址 `source:instance:channel:channelId`，种类写在地址里，不必再靠「它在哪张表里」表达。

    代价落在 `addressable()`：裸 id 条目推不出会话地址（它既不说实例也不说种类），旧代码拿「上一个说话的来源」来补，那正是 QQ 群号变成 Telegram 私聊的路子。所以裸 id 只参与准入判断，不建可发送目标——没人写过话的会话必须写全地址才发得出去，见过话的本来就在表里。半截地址（两段、三段）一律丢弃而不是按最长前缀猜：读它就得猜省掉的是哪一段，而这个猜测决定机器人在哪些房间里说话。
