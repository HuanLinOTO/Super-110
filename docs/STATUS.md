# 实现状态

> 最后更新：2026-11-09 · `pnpm check` = **390 tests passed / 2 skipped / 35 spec files**，typecheck 覆盖 **7 个 project**（core / source-onebot / tool-image-gen / tool-md2img / panel / bundle）。

## DoD 对照

| # | 验收项 | 状态 | 证据 |
|---|---|---|---|
| 1 | 仓库内 e2e | **达成** | `packages/source-onebot/tests/e2e-ingest.spec.ts` 8 项（真归一化 + 真闸门 + 真 Orchestrator + 仓库自带 MockOneBot） |
| 1b | 真机冒烟 | **部分** | 连接 / 解码 / 归一化 / 闸门 / 丢弃可观测性已在真机验证（见下）。**尚未在真机上走通「白名单群内被 @ → 回话 → 派活」**，那一步需要真人在 `747348481` 里 @ 一次 |
| 2 | 真实 LLM 端到端一次 | **达成** | `packages/core/tests/real-llm.spec.ts`：带 key 实跑 **2 passed**（788 ms / 827 ms），覆盖「出文字 + usage 真实」与「能被诱导调用 super110_dispatch 并给出 goal」；无 key 时 2 skipped |
| 3 | WebUI 面板 | **达成** | 独立包 `@super110/panel`：三块（票据 / 群策略 / 出站预览）+ REST + SSE；真机 `GET /super110` → 200 / 11331 B，`GET /super110/api/tickets` → `{"waiting":[],"working":[],"ended":[]}` |
| 4 | 文档 | **达成** | `architecture.md`、`cookbook-add-source.md`、`cookbook-add-tool.md`、`deploy.md`、本文件 |

## 真机证据（独立 `DSH_HOME` = `.dsh-dev`）

```
[super110/panel] panel mounted at /super110
[super110/onebot/default] info: connected to ws://127.0.0.1:3001
[super110] ticket board persisted (0 restored)
[super110] tools available in this deployment: md2img, working_directory
[super110] super boundary: none of the work tools are present
[super110] dropped not-listening from group:1121228168 (event -970905054)
[super110] dropped not-listening from group:172701496 (event 999503001)
```

出站侧同样在真机上验过一条（`scripts/verify-onebot-send.mjs`，目标只允许显式指定）：

```
PASS: send_group_msg → {"message_id":1856942927}
```

浏览器侧（同一个实例，`http://127.0.0.1:3100`）：左侧栏出现「十一灵」入口，点开主区域是票据页，标题行显示「等人 0 · 在干 0 · 已结束 0」——说明 client 半包被 loader 装载、插槽注册成功、并且真的打到了自己 server 半的 `/super110/api/*`。

这六行各证明一件事：面板真的挂上了；OneBot 真的连上了；**票据域真的开了**（storage domain 在这个 profile 里可用）；**能力边界检查真的跑了**；真实群消息走完了 source → 归一化 → 闸门 → 丢弃的全程。

### 关于 `super boundary: none of the work tools are present`

这不是「边界没生效」，而是**这个瘦 profile 里没有可禁的工具**。DSH 的工具来自 **agent preset** 而不是 bundle：一个新建的 `DSH_HOME` 没有默认 preset，所以默认组装只带 `md2img`（我们装的）与 `working_directory`（DSH 内置）。

两件事同时成立：

1. 代码里的 `ctx.tools.restrict({ deny })` 逐名尝试、未知名字忽略，所以在工具齐全的部署里它会禁掉 bash / pwsh / write / edit / subagent / present 等；诊断行 `tools available in this deployment: …` 让操作员一眼看到边界画在哪。
2. 在瘦 profile 里，Super 本来就没有干活工具——边界是「空真」，而不是「假空」。

## 本轮补齐的清单（对应计划缺口）

| 缺口 | 落点 |
|---|---|
| Super 侧能力边界 | `SUPERVISOR_DENY` + 在 `setup` 内逐名 `ctx.tools.restrict({deny})`；不可用时只告警不阻拦启动 |
| `sendTargets` 发信边界 | `resolveSendTargets()` + `ReplyOrchestrator.inspect` 的 `target-denied`；空则回落到监听名单 |
| `adminOnlyGroups` | `gate.maySpeak()`：仅群 owner/admin 或配置里的 owner 能唤醒；与实际 store 覆盖合并 |
| `persona` 可覆盖 | `SuperSession` 的 `persona` 选项，空则用内置十一灵 |
| 启动恢复 | `Orchestrator.recover()` + `Dispatcher.retry()`：按票据里保存的原任务文本重新派发（worker 是 activation，活不过进程） |
| 票据持久化 | `BoardPersistence`（`super110_ticket` / `super110_group` 两个域，写链串行，失败只告警）；没有 storage domain 时退化为内存 |
| 待答问题注入情境 | `situationalContext()` 新增「卡在等人回答」段，来源是票据 `report.questioned` 结构化字段 |
| 服务契约方法 | `listTickets/getTicket/cancelTicket/retryTicket/stageOf/groupPolicy/setGroupPolicy/previewOutbound/currentAttachments/registerTool` |
| 契约测试套件 | `packages/core/src/testing/contract.ts` 导出 `describeSourceContract` / `describeToolContract`，并自证「会拒绝坏实现」 |
| 打断 e2e 的 worker 半边 | `packages/core/tests/interrupt.spec.ts`：人插话 → turn 被 cancel、**worker 的 signal 仍未 abort**、worker 完成、结果进票据、`dispose` 次数为 0 |
| panel 三块 + SSE | `packages/panel`（39 tests）：7 条路由 + 内容不变不重发的 SSE + 单页 HTML（无框架无 CDN） |
| 两个预设都是 PTC | `super110-router` 与 `super110-worker` 都挂 `dsh-tool-executor-ptc`；真机 GUI 会话头部显示 `Super-110 Router`，Super 在 PTC 下调 `super110_status` 拿到了真实票据；worker 在 PTC 下用 pwsh 查到 Node v26.8.1 |
| client 半包 `sidebar.panellist` | `src/client/` → tsdown 打包成 `lib/client.js`（9.4 kB，CJS + `window.__ModuleLoader__` 封装）；真机 GUI 里侧边栏出现「十一灵」入口，点开是票据页（见下「真机证据」第 7 行） |
| md2img 内联 marked / katex / mermaid | 生成 HTML 时就渲染公式；mermaid 按需内联 5.4 MB bundle，8 s 超时**降级成代码块**而不是整卡失败；真浏览器实测**零网络请求** |
| image-gen 参考图四来源 | 路径 / http(s) / data URL / `"session"`（经 `configureImageGen` 由 core 提供当前消息附件） |
| OneBot 反向 WS + 文件出站 + mock 断言 | `src/reverse.ts`（node:http 手写最小 RFC6455，Bearer 校验，无 `ws` 依赖）、file 段、`expectAction/waitForAction` |
| 附件区分图片与文件 | `OutboundAttachment` + `attachmentOf(path)`：按扩展名判断，工具侧仍是路径字符串 |
| 召回（`session_search` 等 5 个工具） | 装 `@deepseek-ai/dsh-session-query` + `-sqlite` + `tool-session-query`，并在 profile 里用 `- insert:` 新增行。真机工具面已出现 `session_search / session_event_search / session_trace / session_event_trace / session_event_read` |
| 压缩与 spill | 用现成的：`dsh-compaction-basic`（默认 bundle 启用）+ `dsh-output-retention`。`dsh-spill-policy` 在 0.2.2-rc.1 里不存在，plan 的包名是记错了 |

## 回话发到哪个群：三个状态

Super 一个会话承载所有群，所以「回给谁」不能靠猜。规则是**只在安全时给默认值**：

| 待回复的会话数 | 省略 `to` 的行为 |
|---|---|
| 1 | 发给那一个 |
| ≥2 | **拒绝**，返回 `ambiguous-target` 并列出候选（`group:100`、`private:900`…） |
| 0（例如从 Web UI 戳它） | 发给最后说话的那个 |

每条入站消息都带 `reply_to="channel:channel_id"` 属性，模型直接抄进 `to`。`progress` 不清账（「还在查」不算回答），只有 `conclusion` 才把一个会话从待回复里移走。`to` 指向一个它没见过的会话时返回 `unknown-target`，**绝不回落到最新那条**。

## 一处与计划的诚实偏差：`super110_wait`

计划 §5.1.4 说「不自建 wait 工具，复用 `dsh-tool-jobs` 的 `job_output(wait)`」。但瘦 profile 里**根本没有 jobs 工具**，于是「等下属干完」只能靠轮询或等下一条消息——这正好是用户明确要避免的体验。

所以自建了 `super110_wait`：阻塞到票据出结果或超时（默认 30 s，上限 600 s），受 `exec.signal` 约束，超时也返回最新状态而不是挂死。`packages/core/tests/wait-tool.spec.ts` 8 项覆盖。

## 仍需人工的一步

在群 `747348481` 里 @ 一下机器人（或私聊 `3509949348`），说一句需要动手的话，例如「查一下 DSH 是什么」，然后看 `http://127.0.0.1:3100/super110` 上的票据。预期：

1. 机器人在群里先回一句（`super110_reply` 的 progress 或 conclusion）；
2. 面板出现一张票据，`working` 栏；
3. worker 完成后票据进 `waiting`（stage `person/review`），机器人再回一句结论。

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
| `scripts/verify-image-gen.mjs` | 用一张参考图打真编辑接口，断言走的是 `edits` 而不是 `reference` 回退（回退时 exit 2） | 无 endpoint/key/image 时 `SKIP` + exit 0 |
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
22. **DSH 的工具来自 agent preset，不是 bundle**：新建 `DSH_HOME` 的默认组装可能只有一两个工具，所以「禁掉 bash」在瘦部署里是空真。用 `tools.definitions()` 把实际可见工具打出来，别猜。
23. **`tools.restrict()` 只能在同一 scope 里调用**（agent 的 `setup`），且未知工具名会抛——逐名 try/catch，并在名字确实存在却仍被拒时告警。
24. **`defineTool` 会把 parameters 编译成 JSON Schema**：契约测试要断言编译后的形态（`type: object` 与 `properties`），不是作者写的简写。
25. **profile 的 config 块是整体替换**：给 Config 加字段后，旧 profile patch 里的那一行会让新字段变成 `undefined`——代码要 `?? []` 兜住，不能靠「schema 会有默认值」的假设。
26. **`tsc -b` 是增量的，但 dsh 加载的是 `lib/`**：改完源码不重建就重启，等于跑旧代码（诊断行不出现就是最明显的证据）。
27. **杀 Windows 上的 dev 实例别用 `Get-CimInstance Win32_Process`**：会连带把 pwsh 的 job runner 打崩（exit 4294967295）。用 `Get-NetTCPConnection -LocalPort <port>` 取 PID 再 `Stop-Process`。
28. **长跑实例用 `Start-Process -WindowStyle Hidden`**：走 pwsh 后台 job 的话，job 一被 kill，子进程与 runner 一起没。
29. **profile patch 顶层 `- id:` 只能覆写已存在的行，新增插件必须 `- insert:`**：写成顶层行会被静默忽略——包装了、配置写了、插件就是不加载。这一条让我误判「DSH 没有 session-query」。
30. **subagent 的 `cwd` 必须自己建**：`startActivation({ request: { cwd } })` 的目录由 session 边界校验为「存在的绝对目录」，不建就是 `working-directory: directory does not exist`，而且失败发生在 worker 启动之前——票据上只剩一条 failed，看不出是目录问题。**第一次真机派活就踩了这个**（工单 tk-1 / tk-2 各一次）。
31. **preset 提供的工具在 `setup` 里查不到**：`installTools(agentCtx)` 跑的时候 preset 世界还在组装，`tools.definitions()` 只能看到全局层（瘦 profile 下就一个 `working_directory`）。同理 `tools.restrict` 只认**全局**工具名，preset 挂的 agent 级工具禁不掉——所以 PTC/预设化之后，**边界必须由预设内容决定**（`tool-fs` 的 `write:false`），restrict 只当全局兜底。
32. **preset 里列插件就得给 required config**：`dsh-tool-fs-search` 的 `sampleOverCapGlobResults` 没有默认值，漏了就 `invalid config`，worker 直接起不来（票据上只有一条 "worker failed to start"）。
33. **从 bundles 里挪走一个包，必须留在 dependencies 里**：把 md2img / image-gen 改成「由预设挂载、不进 bundles」之后，若同时删掉 profile 的 dependency，preset 就解析不到包名。bundles 决定「谁是全局世界」，dependencies 决定「包在不在 node_modules」。
34. **PTC 需要 `ctx.ptcRuntime`**：stock base bundle 提供；缺了不是降级，是**启动直接失败**。
35. **`packages/*/src` 里会有编译脏产物，且它们会遮蔽源码**：一次没有 `outDir` 的 `tsc` 把 42 个 `.js`/`.d.ts` 吐在了源码旁边，之后 vitest 解析 `@super110/core` → `src/index.js`（旧产物）而不是 `src/index.ts`，**测试一直在跑旧代码**。症状是「源码明明改了、测试还是老行为」。修法：删掉它们，并在 `.gitignore` 里挡住。
36. **心跳不能当 liveness**：worker 没有任何进度通道，`heartbeatAt` 只在它报告时更新，而正在干活的 worker 天生沉默。按「60 s 没报告」去 `interrupt`，**杀的是真在干活的活**：实测一个需要三分钟的研究任务在 60 秒被中断两次，报错是 `worker stopped with "aborted"`，看起来像 worker 崩了。现在沉默只记一条 note，杀 worker 只由墙钟（10 min）决定。
37. **会话被归档 = 机器人静默哑掉**：DSH 的 `archived-session-gate` 在 `agent/pre-step` 直接 reject，turn 立刻以 `blocked` 结束——**不发请求、不打日志、不报错**。人从 WebUI 归档任意会话都算合法操作，归档到 resident 会话就成了「连着、在线、一个字都不回」。证据在 session 记录里：消息进来 → `turn/start` → 50 ms 后 `turn/end {kind:"blocked"}`，一个 step 都没有；`.dsh-dev/storages/workspace.json` 的 `archivedSessionIds` 里有 `super110-super`。修法：`SuperSession.ensure()` 每次唤醒前查归档集，命中就 `workspaceRegistry.unarchiveSession()` + warn 一行。**这条坑值半小时**：OneBot 明明 ESTABLISHED、3001 明明通、token 明明对。
38. **storage domain 的 `global` schema 不接受 null**：`defineDomain` 直接拒——`null is the medium's "never written" sentinel, so a stored null could not round-trip`。所以「有没有配置过」不能靠 nullable 表达，必须显式建模成一个字段（`super110_listen` 的 `configured`）。否则「没人配过」和「配成空列表」会塌成同一种状态，前者会让部署种子失效、后者才是真的全部静音。
39. **原生 HMR 是好的，但两个动作会把它弄哑**：`@deepseek-ai/dsh-hmr` 工作正常——`pnpm run build` 之后插件**原地热替换**，进程不重启（`dsh web:` 的 token 不变，pid 不变），OneBot 只断一次重连（`1005`）。踩过的三个坑：(a) **别在线编辑 `- id: hmr` 这一行**——改它会让 HMR 重载自己，新实例的 `appReady.onReady` 再也不会回调，`applicationReady` 永久 pending，此后每一次配置变更都被 `runReload` 里的 `await` 静默吞掉，看起来就是"改了没反应"且没有任何报错。`root` 必须在进程启动前就写进 profile，改完重启一次。(b) 默认 `root: []` **只监听配置文件**，`packages/*/lib` 的变化没人管——必须显式给 `root: ['../../../packages/*/lib']`（相对 profile 目录）。(c) **`root` 必须写绝对路径**：`../../../packages/*/lib` 这种带 `..` 的相对 glob 静默失效，`D:/Projects/Super-110/packages/*/lib` 才行。(d) **只 touch mtime 不算变化**：我拿 `(Get-Item).LastWriteTime = Get-Date` 试了三次都以为监听坏了，真正改内容（`tsc -b` 产出的新 `lib`）才被拾起。另外实测 `profile.patchPath` 的 watcher 会 fire，而 profile 同级的 home patch（`<DSH_HOME>/cordis.patch.yml`）写入不 fire。
40. **设置页的一行由它的「包」标识，不是由它的配置标识**：插件清单走 `metaOf(entry.options.name, base)`，标题和描述读的是**包目录**的 `locale/<lang>.json`。所以两个 preset 挂在同一个 `@deepseek-ai/dsh-agent-preset` 上时，无论 `config.id`/`name` 写什么，两张卡片都显示 dsh 的通用名。想让它显示自己的名字只有一个办法：拥有那个 row —— `@super110/preset` 包（`Symbol.for("cordis.group")` 是全局符号，所以它 import 到的 `EntryGroup.key` 版本和宿主不同也照样生效）。
