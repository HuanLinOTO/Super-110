# Super-110

> **Super** 取自 Super Agent：不是「超级」，是**上级**——与 sub 相对，它位于调度层，负责管理与派发 SubAgent。
> **110** 是机器人名：十一个「灵」，简称**十一灵**。

一个跑在 DeepSeek Harness 上的聊天机器人，先接 QQ，再接别的平台。它的核心是分工，而不是更聪明的单体：

- **Super** 只做四件事：收消息、判断要不要派活、回话、兜底。它不干活。
- **Worker** 在隔离的 SubAgent 里做长任务，上下文互不污染。
- 用户随时插话都能立刻得到回复：Super 的 turn 被打断，但 worker 在后台照跑。
- 全部群共享同一个 Super 上下文，但每个 worker 都拿到足够的会话信息（平台 / 群 / 用户）。

## 为什么这样切

单个 ReAct 循环撑不住「连续 / 高效 / 主动 / 持久」这四条。要同时满足它们，及时回复的人与长任务执行的活必须是**两条命**。

## 仓库结构

```
packages/
├── core/              @super110/core              编排层：ctx.super110、Super 会话、派发、票据、调度、Watchdog
├── adaptor-onebot/    @super110/adaptor-onebot    QQ，OneBot v11（正/反向 WS）
├── adaptor-telegram/  @super110/adaptor-telegram  Telegram Bot API（长轮询）
├── adaptor-matrix/    @super110/adaptor-matrix    Matrix CS API（/sync 长轮询）
├── adaptor-slack/     @super110/adaptor-slack     Slack（Socket Mode）
├── adaptor-discord/   @super110/adaptor-discord   Discord（Gateway v10）
├── adaptor-feishu/    @super110/adaptor-feishu    飞书 / Lark（HTTP 回调）
├── adaptor-dingtalk/  @super110/adaptor-dingtalk  钉钉（Stream）
├── adaptor-wecom/     @super110/adaptor-wecom     企业微信（智能机器人长连接）
├── adaptor-qqbot/     @super110/adaptor-qqbot     QQ 开放平台官方机器人
├── adaptor-github/    @super110/adaptor-github    GitHub issue / PR 评论（REST 轮询）
├── panel/             @super110/panel             WebUI 面板（票据 / 群策略）
├── tool-md2img/       @super110/tool-md2img       markdown → 图片（Super 用它回长内容）
├── memory/            @super110/memory            长期记忆：主题文件、索引注入、recall
├── dreaming/          @super110/dreaming          离线巩固：把日志提炼成记忆并直接落地
├── impression/        @super110/impression        人物档案：按人记录印象，super 与 worker 只读查询
├── speculative/       @super110/speculative       投机执行：旁听没人叫它的会话，查清楚了才开口
├── preset/            @super110/preset            声明 agent 预设（worker / router / dreamer）
├── worker-prompt/     @super110/worker-prompt     下属的干活准则（挂在 worker 预设里）
└── bundle/            @super110/bundle            汇总 patch，一次挂载全部

deploy/                容器部署：Dockerfile、compose、production profile 模板、反代配置
```

每个 adaptor 都带一个假服务端（`./testing` 导出），测试不打真实平台。

DSH 已经有的能力一律不重造：bash / web / 浏览器 / 子代理 / 后台任务 / 会话检索 / spill / 压缩 / 待答问题 / 定时任务 / 面板组件，全部用现成包。

## 平台

对平台只承诺一件事：[Source 契约](docs/cookbook-add-source.md)。收发是平台自己的能力，准入、派发、票据全在内核——所以换平台是加一个包，不是改一遍。

| 平台 | 传输入口 | 要填的凭据 | 只需出站 |
|---|---|---|---|
| QQ（OneBot） | OneBot v11，正向 / 反向 WebSocket | `endpoint` / `token` / `selfId` | 反向模式除外 |
| QQ（官方） | 开放平台机器人 API，WebSocket | `appId` + `clientSecret` | 是 |
| Telegram | Bot API 长轮询 | `token` | 是 |
| Matrix | CS API `/sync` 长轮询 | `homeserverUrl` + `accessToken`（或 `userId` + `password`） | 是 |
| Slack | Socket Mode | `botToken`（`xoxb-`）+ `appToken`（`xapp-`） | 是 |
| Discord | Gateway v10 | `token` | 是 |
| 飞书 | HTTP 回调 | `appId` + `appSecret` + `verificationToken` | **否，要公网地址** |
| 钉钉 | Stream | `clientId` + `clientSecret` + `robotCode` | 是 |
| 企业微信 | 智能机器人 WebSocket | `botId` + `botSecret` + `botName` | 是 |
| GitHub | REST 轮询 `/notifications` | `token`，留空就借本机 `gh` 已登录的那个 | 是 |

十个可以同时挂，一个包只接一位。飞书默认走长连接，也可以改成 HTTP 回调——**只有回调模式**需要外面能打进来（反代或内网穿透）；其余全部是出站连接，跑在任何 NAT 后面都行。

GitHub 这一位和别的不一样：它用的是**人的账号**，不是机器人账号。适配器发出去的评论、头像、用户名，在 issue 里看起来就是这个人本人在说话。GitHub 上没有便宜的「装一个 bot」路径（GitHub App 要装进仓库、要私钥、要回调地址），所以这边直接借账号的令牌——换成机器人账号的令牌，再把 `mention` 设成那个账号名，身份也就换了。

它的入站也不是长连接：GitHub 不主动推，适配器轮询 `/notifications` 问「哪里有动静」，再用 `since` 拉增量评论。代价是延迟等于轮询间隔（默认 60 秒），好处是同样不需要公网。会话地址是 `owner/repo#12`——issue 和 PR 共用一套编号，所以不用分开写。

**通知覆盖不到的地方要填 `repos`**。GitHub 不会把「你自己仓库里你自己发的评论」通知给你——在自己的 issue 里 @ 机器人，通知流是空的，等一辈子也不会有反应。把仓库写进 `repos`，适配器就每轮直接问一次 `/repos/o/r/issues?since=…`，一个仓库一次请求，没人通知也看得见。填了之后通知流也只跟这几个仓库，不填就还是只跟通知走。

**凭据两个来源，挑一个**。本机装过 `gh` 并 `gh auth login` 过，就借那一份（`gh auth token`），一个字都不用填；或者填一个 classic PAT——[这个链接](https://github.com/settings/tokens/new?scopes=repo,workflow,notifications,read:org,gist&description=Super-110)已经把该勾的五个 scope 勾好了。令牌只喂给这个插件，你自己的 `gh` 用的还是你登录的那个账号。

它比别的适配器多一样东西：一个 `github` 工具，跑的就是 `gh` 命令行本身（`["pr","list","--repo","owner/repo"]` 这样的参数原样传下去）。没有重新实现一遍 gh 的打算——那会是一份手抄的、永远跟不上上游的副本。它注册在全局层，worker 直接继承；router 本来一条全局工具都看不见，`SUPERVISOR_ALLOW` 里给它开了口子，因为 GitHub 的会话本身就是活儿，「帮我看下那个 PR」不该为此唤醒一个工人再等它汇报。

两个 QQ 是不同的东西：`adaptor-onebot` 走 OneBot 实现，私人号也能用，身份是 QQ 号；`adaptor-qqbot` 走开放平台官方 API，要审核过的机器人，**身份是 openid**——同一个人在不同机器人下 openid 不同，所以 `owners` 和听力名单里填的是 openid，不是 QQ 号。两者 `kind` 不同，可以并存。

听力名单只有一张，两个长度。写全 `feishu:default:private:oc_000000000000` 就只开这一个会话；只写 id 就是每个平台、每种会话都算，单平台部署一个字都不用改。四个部分各自防一种冒充：平台（Telegram 的私聊 id 就是用户 id，而用户 id 是一个 QQ 号也可能是的数字）、实例、会话种类（群和私聊可以是同一个号码）、会话 id。

两段、三段的半截地址不算数——读它就得猜省掉的是哪一段，而这个猜测决定机器人在哪些房间里说话。会话 id 是第三个冒号之后的全部，所以 GitHub 的 `owner/repo#12`、Matrix 的 `!abc:server` 里自带的分隔符不会被拆开。

每个平台能读到的东西不一样。读不到的内核会降级成一句人话，不会编：

| 能力 | 谁有 |
|---|---|
| 按 id 读回原句 | Matrix / Slack / Discord / 飞书 / GitHub（飞书还靠本进程发出的 id 集合，重启后失效）。Telegram 只能读随消息送来的那一份；QQ 两种、钉钉、企业微信都没有这个接口 |
| 读上文 | Matrix / Slack / Discord / 飞书 / GitHub |
| 展开合并转发 | 只有 OneBot QQ —— 别的平台没有这种元素 |
| 发文件 | 全部，但钉钉只发 URL 图片，企业微信只记附件类型不下载，GitHub 只能贴 URL（评论没有上传） |

### 参考

多平台这条路不是这条项目先走的。[**xmanrui/dsh-im**](https://github.com/xmanrui/dsh-im) 把微信 / 飞书 / 钉钉 / 企微 / QQ / Slack / Telegram / Discord / WhatsApp / iMessage / Matrix 十一个渠道装进一个 DSH 插件，是本项目判断「渠道适配器该怎么切、什么该留在内核、什么该让给平台」时最直接的一面镜子，也是「这件事值得做」的证据。

代码没有复用，形态也不同。dsh-im 是一个插件管十一个内置渠道：扫码配机器人、流式过程卡片、每个机器人独立的工作区与模型。这边是一个渠道一个包，只走 Source 契约，不碰平台富文本，准入是内核一张表。同一批平台被切成两种形状——多一面镜子，就能看出哪条缝是必须的，哪条只是习惯。

它有的十一个渠道里，这边接了八个（QQ 两种接法都做了）。**没接的三个，理由都说在明处**：

- **微信** — dsh-im 走的是腾讯 iLink 通道，那条没有公开文档。照猜实现一遍，就是用一个会随时失效的协议换一个「支持」的名分。
- **WhatsApp** — 多设备协议是 Signal 双棘轮加 Noise 握手，非挂 Baileys 那类库不可。这个仓库的传输层要能注入、能自己测，引进来两头都保不住。
- **iMessage** — 只能从 macOS 上通过 Messages.app，本仓库在 Windows 上开发。

反过来，这边比它多接了两件事。一件是 QQ 的两种接法同时存在：`adaptor-onebot` 走 OneBot 实现（私人号也能用），`adaptor-qqbot` 走开放平台官方 API（要审核过的机器人，身份是 openid 不是 QQ 号）。两个包并存，`kind` 不同，名单也分得开。

另一件是 GitHub。dsh-im 的十一个渠道全是即时通讯，没有代码托管那一侧；这边的 `adaptor-github` 把 issue / PR 评论当成会话来接——因为对很多人来说，「这个 bug 谁跟一下」本来就发生在 issue 里，而不是在群里。它验证的是同一件事：Source 契约不假设平台长得像聊天软件，只假设平台上有「一个地方」和「往那个地方放一条消息」。

**一个诚实的缺口**：`adaptor-wecom` 的帧格式不是从官方文档抄来的——企业微信那个说明页是单页应用，正文抓不到。格式是靠对照两个独立开源实现交叉核对出来的，**没有真实机器人验证过**。最可能需要实地校对的一处：`aibot_send_msg` 到底要不要带 `chat_type`（整数 1/2）—— 两个开源实现一个有、一个没有，这边跟着有的那个。其余逐条假设都在 `wire.ts` 和那一行自己的 patch 注释里。传输层能离线测的部分都测了；帧本身是一份查得很认真的猜测。

## 开发

```sh
pnpm install
pnpm check          # typecheck + test
pnpm run build
```

### 起一个实例：`pnpm dev`

```sh
pnpm run link:dev   # 第一次：把每个包链进 .dsh-dev 的 dev profile
pnpm dev            # 构建后在前台起实例，Ctrl-C 停
```

`dev` 只做三件事，都不该由你手工记：

1. **先构建**。dsh 加载的是 `lib/`，而 `tsc -b` 是增量的 —— 忘了重建就得到「我改了代码但没反应」，和真实 bug 长得一模一样。
2. **固定 `DSH_HOME=.dsh-dev`**，绝不碰操作员自己的 `~/.dsh`。
3. **密钥从 profile 的凭据文件读**（`.dsh-dev/.credentials.yaml` 的 `refs:`），转成环境变量再启动。密钥不进 shell 历史，也不进仓库。

### 改完代码怎么办：`pnpm run build`

**不用重启。** dsh 的原生 HMR 会原地换掉插件（pid 不变、token 不变、插件自己再 apply 一次）。前提是 profile 里这三样同时到位，dev profile 已经写好：

```yaml
- id: hmr
  config:
    root: [ 'D:/Projects/Super-110/packages' ]
    # 默认 ignored 里有 '**/.*'，而 DSH 拿「相对 profile 目录」的路径去匹配：
    # profile 之外的模块转出来是 '../../../packages/...'，'..' 以点开头，
    # 正好被当成隐藏路径忽略——文件变了，watcher 一声不响。
    ignored: [ '**/node_modules', 'cache', 'data' ]
```

所以改代码的循环就是一句 `pnpm run build`。这三条缺一条都是**静默失效**，没有报错也没有日志，细节和判定方法在 `docs/STATUS.md` #39。

第一次起实例、或改了 `root`/`ignored`/`dev-run.mjs` 这类只在进程启动时读的东西，才需要重启：

```powershell
# 停
Get-NetTCPConnection -LocalPort 3100 -State Listen | % { Stop-Process -Id $_.OwningProcess -Force }
# 起（后台；日志写在 .dsh-dev/）
Start-Process node -ArgumentList 'scripts/dev-run.mjs' -WindowStyle Hidden `
  -RedirectStandardOutput '.dsh-dev/dev.out.log' -RedirectStandardError '.dsh-dev/dev.err.log'
```

`pnpm dev` 故意是前台阻塞的（和 `vite` / `next dev` 一致）；要后台跑就用上面那条 `Start-Process`。试过自带 detach 的 `dev:bg`：Windows 上 pnpm 会一直等那个脱离的子进程，命令永不返回 —— 后台化是 shell 的职责。

`dev-run.mjs` 给 node 加了 `--expose-internals`：没有它 `@deepseek-ai/dsh-hmr` 的构造函数直接抛错（`if (!this.ctx.loader.internal) throw`），而 profile 里那一行**照旧显示为存在** —— 服务没有、行还在，看起来一切正常，实际上什么都没在监听。

日志里的 `dsh web: http://127.0.0.1:3100/?token=…` 就是 GUI 地址，**每次重启 token 都会变**。停止：`Get-NetTCPConnection -LocalPort 3100 -State Listen | % { Stop-Process -Id $_.OwningProcess -Force }`。

### 本地开发：**必须**用独立的 DSH_HOME

`dev` 已经替你做了，手工启动时等价于：

```sh
export DSH_HOME="$PWD/.dsh-dev"        # PowerShell: $env:DSH_HOME = "$PWD\.dsh-dev"
export SUPER110_LLM_API_KEY='…'
dsh --profile dev --no-open
```

`link:dev` 做的是那串 `dsh plugin --profile dev add link:packages/*`，写在 `scripts/dev-link.mjs` 里。
为什么必须隔离：共用一个 `DSH_HOME` 会和操作员的日常实例抢 credentials、抢 state 目录、抢端口；他的 profile 里也会混进不属于他的东西。

### NearBot 会话

在 NearBot 中创建 Bot，在 Resources 为它预留 Sandbox 并签发 bridge token。
启用 bundle 的 `super110-nearbot` 行（独立安装：`dsh plugin add @super110/adaptor-nearbot`），
并把每个 token 配到一个 Super-110 Bot：

```yaml
- id: super110-nearbot
  disabled: false
  config:
    instances:
      - id: support-inbox
        botId: support
        url: https://neartoken.example.com
        token: <support 的 NearBot bridge token>
```

在 `super110-core` 的 `bots` 中配置 `id: support`；如设置了 `sources`，加入
`nearbot/support-inbox`。每个实例使用不同的 token；本地 Bot ID 不必与 NearBot 的 Bot ID 相同。
令牌只写到私有 profile，不提交到 Git；24 小时到期后换新令牌。远端连接使用 HTTPS。
如设置了监听白名单，用 `nearbot:support-inbox:session:<sessionId>` 放行会话。

每条 NearBot 消息只接受一次纯文本结论（最多 16,000 UTF-8 字节）；不支持主动发送、
进度消息或附件。同一会话有多条未回复消息时，复制消息各自的 `reply_to`，不要只填会话 ID。
未回复的消息保留在 NearBot 队列；在同一个 Super-110 进程中续租或重新连接不会重复唤醒 Bot。
进程重启后，未完成的命令仍可能重投。`super110_nearbot_request_approval` 可让有该工具
权限的 worker 向对应 NearBot 的 Inbox 提交提议；它不会执行提议的操作。

若 NearBot 部署支持 Sandbox 级生命周期桥接，可改用一个 Sandbox token 管理该租户的 Bot：

```yaml
- id: super110-nearbot
  config:
    nearbot:
      url: https://nearbot.example.com
      token: <Sandbox 级 bridge token>
```

适配器通过 `POST /api/bridge/commands` 接收带有 `id`、`leaseId`、`leaseUntil`、`botId` 的命令：
`bot.create`（带 `name`、`persona`，可选 `model: { provider, model }`，省略时不改变模型）创建或更新 Bot，
`bot.delete` 删除 Bot（不存在也成功）。处理后向 `POST /api/bridge/events` 发送
`{type: "command.ack", commandId, leaseId, ok, error?}`，预期 HTTP 204。
`session.message` 按 `botId` 路由；Bot 未就绪时不答复，等待命令重新租用。

动态 Bot 配置和已处理命令写入 `<stateDir>/nearbot-bots.json`，不含 token。
重启恢复 Bot；删除 Bot 会停止其工作和连接，但保留 `<stateDir>/bots/<botId>`。
桥接只管理它创建的 Bot，不会接管静态配置中的 Bot。该模式不支持 Bot 级审批提议。

该模式需要支持 Worker 执行的 NearBot Control：已托管 Bot 派活时会创建独立的
Worker Session，Control 负责沙箱配额、启动和释放。票据记录 Session ID 和尝试次数，重启时以同一尝试的请求 ID
重新连接，不创建第二个沙箱。静态 Bot 和每 Bot token 实例仍使用进程内 worker。
Worker 模板使用同一 Super-110 镜像，由 relay 注入 `NEARBOT_URL`、
`NEARBOT_WORKER_TOKEN`、`NEARBOT_SESSION_ID`、`SUPER110_LLM_API_KEY` 后启动
`super110-entrypoint --worker`。Worker 在会话中发布进展、UTF-8 文本产物和结果；
被阻塞时由 Bot 转达澄清问题，答复回到同一个 Worker。

### 验证上游 provider

这个项目依赖 provider 的四件事，而它们恰恰是最容易因部署而异的地方：

```sh
SUPER110_LLM_API_KEY=… node scripts/verify-gateway.mjs
# 无 key 时打印 SKIP 并 exit 0，CI 不需要密钥也能绿
```

检查项：流式 usage（token 计量靠它）、tool calling（整个派活链路靠它）、`response_format: json_schema`（worker 的结构化报告靠它）、`reasoning_effort`（唯一真能关掉思考的开关，Super 靠它换延迟）。

只硬断言 `off → reasoning_tokens === 0`。`high` 不保证产生推理 —— 模型觉得简单的问题可以自己跳过，那不是 provider 故障。

### 两个会咬人的地方

1. **`@deepseek-ai/*` 的 `latest` 是旧线**。不带版本号安装会拿到不兼容版本，dsh 的版本门禁会拒绝加载并打印一堆 `requirements`。永远显式写运行时版本（`dsh --version`）。
2. **`dsh plugin add` 被 pnpm 的 `allowBuilds` 拦下时**，装是装上了但不会被登记进 profile 的 `bundles`。这时要么在 profile 的 `pnpm-workspace.yaml` 里放行（`@google/genai`、`protobufjs` 常见），要么手工把它补进 `package.json` 的 `dsh.profile.bundles`。

## 配置

`packages/core/cordis.patch.yml` 里是首次启动的种子值。运行期在 Settings → Plugins 改，或在 profile 的 `cordis.patch.yml` 里按 `id` 覆写（整块替换，要重述全部键）。

凭据一律走 DSH 的凭据 seam，用环境变量名引用，**仓库里不出现任何密钥**：

| 引用名 | 用途 |
|---|---|
| `SUPER110_LLM_API_KEY` | 对话模型（OpenAI 兼容 provider） |

两个边界值得单独记住：

| 字段 | 管什么 | 空值含义 |
|---|---|---|
| `listenMode` + `listen` | 名单是「只回应这些」还是「除了这些都回应」 | 白名单空＝什么都不听；黑名单空＝全都听 |
| `adminOnlyGroups` | 哪些群只有管理员能叫醒它 | 谁都能叫 |

听和说是同一张表。曾经有过第二个白名单 `sendTargets`，它一配就会让所有不在里面的群全哑掉，而解析目标的代码又不认识它列出来的那些会话——于是机器人干了活却一句话也发不出，日志里零报错。

### 单进程运行多个 Bot

在核心配置行 `super110-core` 添加 `bots`，然后在相应适配器配置行添加
`instances`。例如，以下是分别合入核心和 Slack 两行的配置片段：

```yaml
# super110-core
bots:
  - id: support
    persona: 负责支持
    sources: [slack/support-app]
  - id: triage
    persona: 负责分类
    sources: [slack/triage-app]
# super110-slack
instances:
  - id: support-app
    botId: support
    credentials:
      botToken: ${SUPPORT_SLACK_BOT_TOKEN}
      appToken: ${SUPPORT_SLACK_APP_TOKEN}
  - id: triage-app
    botId: triage
    credentials:
      botToken: ${TRIAGE_SLACK_BOT_TOKEN}
      appToken: ${TRIAGE_SLACK_APP_TOKEN}
```

每个连接实例只绑定一个 Bot。Bot 可以覆盖 `model: { provider, model }`
和 `permissions: { preset, policy }`，省略则沿用部署配置。各 Bot 有独立
的常驻会话、工作目录、看板、记忆和 Worker 池；在面板中选择要查看的 Bot。
多 Bot 的部署级设置仍从 profile 修改，不通过单个 Bot 的面板写入。
没有配置 `bots` 和 `instances` 时，原有连接和状态继续由默认 Bot 使用。

## 文档

- [实现计划](docs/plans/2026-11-08-super-110-superagent-qq-bot.md)
- [架构](docs/architecture.md) · [部署](docs/deploy.md) · [容器部署](docs/deploy-docker.md) · [实现状态与陷阱清单](docs/STATUS.md)
- 新增 Source：[cookbook-add-source.md](docs/cookbook-add-source.md) · 新增工具：[cookbook-add-tool.md](docs/cookbook-add-tool.md)
