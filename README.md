<p align="center">
  <img src="docs/assets/hero.svg" alt="Super-110 — 基于 DeepSeek Harness 的多渠道机器人套件" width="100%" />
</p>

# Super-110

**Super** 取自 Super Agent，与 sub 相对，指位于调度层的上级代理；**110** 是机器人名字「十一灵」的简称。

Super-110 是一套运行在 DeepSeek Harness（DSH）上的多渠道聊天机器人插件。它把「即时接话」和「耗时干活」拆进两类独立的会话：

- **Super（常驻调度会话）**：接收各平台消息、判断是否派单、回复用户、汇总进度。预设中不挂载 Shell，文件系统只读，所有接入群聊与私聊共用同一个 Super 上下文，通过 `<msg source=… channel_id=… sender=…>` 标签区分消息来源。
- **Worker（隔离执行子代理）**：在独立的 SubAgent 中执行长任务，拥有 Bash / PowerShell、文件读写、网页检索以及 PTC（`run_code` 编程编排工具调用），只向票据写入结构化报告，不具备直接向聊天平台发信的工具。
- **插话不中断后台任务**：用户在群里追问或插话时，Super 当前轮次会立即取消并优先回话；运行中的 Worker 绑定在票据独立的 `AbortController` 上，继续在后台执行。
- **零源码侵入**：所有扩展均建立在 DSH 的 `ctx.*` 服务注册与拦截接口上，直接复用 DSH 现有的 Shell、检索、FTS5 会话查询、输出落盘、上下文压缩、定时任务与 WebUI 模块加载器。

## 架构概览

<p align="center">
  <img src="docs/assets/architecture.svg" alt="Super-110 系统架构图" width="100%" />
</p>

入站消息经各平台适配器归一化为 `Trigger` 后交由内核准入与去重；需要执行的任务写入 `TicketBoard`，由 `WorkerPool`（含 1 个专供用户推进已有票据的保留槽）分配并发槽位，并由独立时钟的 `Watchdog`（默认 5 秒）巡检会话日志游标停滞、超时降级与待交付提醒。完整数据流与状态派生规则见 [docs/architecture.md](docs/architecture.md)。

## 仓库结构

```text
packages/
├── core/               @super110/core               编排内核：ctx.super110、常驻会话、派单、票据、调度、Watchdog
├── preset/             @super110/preset             Agent 预设声明（router / worker / dreamer）
├── worker-prompt/      @super110/worker-prompt      Worker 执行准则提示词组件
├── adaptor-onebot/     @super110/adaptor-onebot     QQ（OneBot v11 正向 / 反向 WebSocket）
├── adaptor-qqbot/      @super110/adaptor-qqbot      QQ 开放平台官方机器人（WebSocket）
├── adaptor-telegram/   @super110/adaptor-telegram   Telegram Bot API（长轮询）
├── adaptor-matrix/     @super110/adaptor-matrix     Matrix Client-Server API（/sync 长轮询）
├── adaptor-slack/      @super110/adaptor-slack      Slack（Socket Mode）
├── adaptor-discord/    @super110/adaptor-discord    Discord（Gateway v10）
├── adaptor-feishu/     @super110/adaptor-feishu     飞书 / Lark（默认 WebSocket 长连接，可选 HTTP 回调）
├── adaptor-dingtalk/   @super110/adaptor-dingtalk   钉钉（Stream 长连接）
├── adaptor-wecom/      @super110/adaptor-wecom      企业微信（智能机器人 WebSocket）
├── adaptor-github/     @super110/adaptor-github     GitHub Issue / PR 评论（REST 轮询 + gh 工具）
├── adaptor-nearbot/    @super110/adaptor-nearbot    NearBot 会话桥接与 Sandbox 托管 Worker
├── memory/             @super110/memory             长期记忆：主题文件、索引注入、recall
├── dreaming/           @super110/dreaming           离线巩固：后台提炼会话日志并写入记忆
├── impression/         @super110/impression         人物档案：按人归档印象，供 Super 与 Worker 只读查询
├── speculative/        @super110/speculative        投机执行：旁听未点名会话，确认有结论再递交（默认关闭）
├── panel/              @super110/panel              WebUI 看板（票据管理 / 群策略 / 出站预览）
├── tool-md2img/        @super110/tool-md2img        Markdown 渲染转图片工具
├── computer-use/       @super110/computer-use       X11 桌面控制工具（供具备桌面环境的 Worker 使用）
└── bundle/             @super110/bundle             聚合 patch，一次性挂载整套插件栈

deploy/                 容器构建与部署：Dockerfile、compose、生产 profile 种子、Nginx 反代模板
```

各聊天与代码托管适配器均内置离线模拟服务端，单元与集成测试不请求外部真实平台。

## 接入平台

平台侧只负责实现 [Source 契约](docs/cookbook-add-source.md)（收发消息与可选的上下文回读），准入名单、派单与票据统一留在内核。11 个适配器按需启用，可同时挂载：

| 平台 | 传输方式 | 必填凭据 | 仅需出站连接 |
|---|---|---|---|
| QQ（OneBot） | OneBot v11 正向 / 反向 WebSocket | `endpoint`、`token`、`selfId` | 正向模式是；反向模式需入站监听 |
| QQ（官方） | 开放平台机器人 WebSocket | `appId`、`clientSecret` | 是 |
| Telegram | Bot API 长轮询 | `token` | 是 |
| Matrix | CS API `/sync` 长轮询 | `homeserverUrl` + `accessToken`（或 `userId` + `password`） | 是 |
| Slack | Socket Mode | `botToken`（`xoxb-`）、`appToken`（`xapp-`） | 是 |
| Discord | Gateway v10 | `token` | 是 |
| 飞书 / Lark | WebSocket 长连接（默认）或 HTTP 回调 | `appId`、`appSecret`（回调模式另配 `verificationToken` / `encryptKey`） | 长连接是；回调模式需公网可达 |
| 钉钉 | Stream 长连接 | `clientId`、`clientSecret`、`robotCode` | 是 |
| 企业微信 | 智能机器人 WebSocket | `botId`、`botSecret`、`botName` | 是 |
| GitHub | REST 轮询 `/notifications`（可选 `repos`） | `token`（留空则读取本机 `gh auth token`） | 是 |
| NearBot | Bridge HTTP 轮询 | `url`、`token`（实例级或 Sandbox 级） | 是 |

除飞书切换为 `mode: callback` 及 OneBot 反向 WebSocket 模式外，其余接入方式均为纯出站连接，可直接部署在 NAT 内网环境。

### 平台差异与接入说明

- **两种 QQ 适配器可并存**：`adaptor-onebot` 对接 OneBot v11 实现（支持个人号，用户 ID 为 QQ 号）；`adaptor-qqbot` 对接官方开放平台 API（需审核机器人，用户 ID 为机器人维度的 `openid`）。两者 `kind` 独立，`owners` 与监听名单按各自 ID 体系填写。
- **GitHub 接入**：
  - 使用账号令牌以普通用户身份收发评论（如需独立机器人身份，换用机器人账号的令牌并配置 `mention`）。会话地址为 `owner/repo#12`，Issue 与 PR 共用编号。
  - 默认每 60 秒轮询 `/notifications` 并按 `since` 拉取增量评论。GitHub 不会为「自己在自有仓库下发布的评论」生成通知；若需监听自有仓库，将其写入 `repos`，适配器会直接轮询 `/repos/<owner>/<repo>/issues?since=…`（配置 `repos` 后通知流也仅处理所列仓库）。
  - 入站消息就是评论；但一个还没人评论的线程，它的正文（Issue / PR 的描述）也会被读一次——正文里 `@` 到本账号同样是请求，而它永远不在评论流里。有了评论之后正文只算上下文，重启也不会重答。
  - 凭据可留空以直接复用本机已登录的 `gh auth token`，或填入勾选 `repo, workflow, notifications, read:org, gist` 权限的 [classic PAT](https://github.com/settings/tokens/new?scopes=repo,workflow,notifications,read:org,gist&description=Super-110)。
  - 额外注册全局工具 `github`（将参数直接传给本机 `gh` CLI），并在 `SUPERVISOR_ALLOW` 中对 Super 放行，可在 Issue / PR 会话中直接查询仓库状态。
- **NearBot 会话桥接**：
  - **单实例令牌模式**：启用 `super110-nearbot`，在 `instances` 中为每个预留 Sandbox 配置 `id`、`botId`、`url` 与 24 小时有效期的 bridge `token`，并在 `super110-core` 的 `bots`（及可选 `sources: [nearbot/<id>]`）中声明对应 Bot。白名单条目格式为 `nearbot:<instance>:session:<sessionId>`。每条入站消息仅接受一次纯文本结论（上限 16,000 UTF-8 字节），不支持主动发信、进度消息或附件；同一会话有多条未回消息时需传入各自的 `reply_to`。具备权限的 Worker 可用 `super110_nearbot_request_approval` 向 NearBot Inbox 提交审批提议。
  - **Sandbox 生命周期托管模式**：配置 `nearbot: { url, token }` 后，适配器通过 `POST /api/bridge/commands` 接收带租约的 `bot.create`、`bot.delete` 与 `session.message` 命令，处理后向 `POST /api/bridge/events` 回传 `command.ack`（动态配置保存在 `<stateDir>/nearbot-bots.json`，不含 token，且不接管静态配置的 Bot）。托管 Bot 派单时由 NearBot Control 分配独立沙箱运行 `super110-entrypoint --worker`，重启后按票据记录的 Session ID 与尝试序号重连原沙箱；此模式不支持 Bot 级审批提议。
- **企业微信协议现状**：企业微信文档页为前端渲染页，当前 `adaptor-wecom` 的帧结构对照两份开源实现交叉整理而成，尚未经真实机器人联调（例如 `aibot_send_msg` 是否必带整数 `chat_type` 需实测核对，详见 `packages/adaptor-wecom/src/wire.ts`）。

各平台接口支持范围不同，平台未提供的读能力由内核降级为文字提示：

| 读侧 / 媒体能力 | 平台支持情况 |
|---|---|
| 按 ID 读回被引用原消息 | Matrix、Slack、Discord、GitHub、飞书（飞书依赖本进程记录的已发消息集合，重启后失效）；Telegram 仅能读取随当前消息附带的引用体；两种 QQ、钉钉、企业微信无此接口 |
| 拉取上文历史 | Matrix、Slack、Discord、飞书、GitHub |
| 展开合并转发 | 仅 OneBot QQ |
| 发送文件与图片 | 全平台支持基础发信；钉钉仅发图片 URL，企业微信仅记录入站附件类型不下载，GitHub 评论仅附链接 |

### 相关项目与取舍

多渠道适配的切分参考了 [xmanrui/dsh-im](https://github.com/xmanrui/dsh-im)（单插件内置 11 个 IM 渠道，带扫码配置与独立工作区）。Super-110 采用单渠道单包、内核统一准入的结构，额外覆盖了 QQ 官方机器人与 GitHub Issue / PR，未接入以下三个渠道：

- **微信**：私有 iLink 通道无公开协议文档，随时可能失效。
- **WhatsApp**：多设备协议依赖 Signal 双棘轮与 Noise 握手，引入重型第三方库后难以维持传输层离线注入测试。
- **iMessage**：依赖 macOS 本机 `Messages.app`，本仓库主要在 Windows 与 Linux 容器环境下开发运行。

## 配置

`packages/core/cordis.patch.yml` 提供首次启动的默认种子。运行期可在 WebUI `Settings → Plugins` 中修改，或在 profile 的 `cordis.patch.yml` 中按 `id` 覆写（按 `id` 覆写会整块替换 `config`，需写全该插件的所有配置键）。

所有密钥均通过环境变量名接入 DSH 凭据层（如对话模型网关使用 `SUPER110_LLM_API_KEY`），配置文件与代码仓库中不保存明文凭据。

### 准入与监听名单

| 字段 | 作用 | 空值行为 |
|---|---|---|
| `listenMode` + `listen` | 控制名单作为白名单（仅回应列表内会话）或黑名单（回应列表外会话）；入站准入与出站发信共用同一张表 | 白名单为空时不回应任何会话；黑名单为空时回应全部会话 |
| `adminOnlyGroups` | 指定仅群管理员可唤醒机器人的群聊 | 留空时所有群成员均可唤醒 |

`listen` 条目只支持两种长度：

1. **完整四段地址** `<platform>:<instance>:<channelType>:<id>`（例如 `feishu:default:private:oc_000000000000`），分别隔离平台、连接实例、会话类型（群聊与私聊可能同号）和会话 ID。第三个冒号后的全部字符均归入会话 ID，不会截断 `owner/repo#12` 或 `!abc:server`。
2. **裸会话 ID** `<id>`，对所有平台和会话类型生效，适合单平台部署。

不支持两段或三段的省略写法，避免跨平台同号时产生歧义。

### 单进程运行多个 Bot

在 `super110-core` 中声明 `bots`，并在各适配器的 `instances` 中将连接实例绑定到对应的 `botId`：

```yaml
# super110-core
bots:
  - id: support
    persona: 负责用户支持与排障
    sources: [slack/support-app]
  - id: triage
    persona: 负责工单分类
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

每个连接实例只绑定一个 Bot。单个 Bot 可单独覆盖 `model: { provider, model }` 与 `permissions: { preset, policy }`，未指定时继承全局部署配置。各 Bot 拥有独立的常驻会话、工作目录、票据板、长期记忆和 Worker 池，可在 WebUI 看板中切换查看；未配置 `bots` 与 `instances` 时自动退回单默认 Bot 模式。

## 开发

```sh
pnpm install
pnpm check          # typecheck + vitest
pnpm run build
```

### 启动本地开发实例

本地开发必须使用独立的 `DSH_HOME`（仓库默认使用 `.dsh-dev/`，已加入 `.gitignore`），避免与宿主机的 `~/.dsh` 争抢凭据、状态目录与监听端口。

```sh
pnpm run link:dev   # 首次执行：将 packages/* 链接进 .dsh-dev 的 dev profile
pnpm dev            # 先执行增量构建，再以前台模式启动实例（Ctrl-C 停止）
```

`pnpm dev`（`scripts/dev-run.mjs`）会自动完成四步：先执行 `build` 更新 `lib/`、固定 `DSH_HOME=.dsh-dev`、读取 `.dsh-dev/.credentials.yaml` 中的 `refs:` 注入为环境变量、自动生成 `hmr` 监听配置，并以 `--expose-internals` 参数启动 Node 进程。启动后从终端日志读取 `dsh web: http://127.0.0.1:3100/?token=…` 打开管理界面（每次重启会生成新 token）。

不经脚本手动启动的等价命令：

```sh
export DSH_HOME="$PWD/.dsh-dev"        # PowerShell: $env:DSH_HOME = "$PWD\.dsh-dev"
export SUPER110_LLM_API_KEY='…'
dsh --profile dev --no-open
```

### 热重载（HMR）与后台启停

实例运行期间修改代码后，只需执行：

```sh
pnpm run build
```

DSH 的原生 HMR 会在不重启进程、不刷新 WebUI token 的情况下重载变更插件。`scripts/dev-run.mjs` 会在每次启动时为 dev profile 写入 `hmr.root`（仅监听各包的 `lib/` 目录）与 `ignored`：

```yaml
- id: hmr
  config:
    root:
      - 'D:/Projects/Super-110/packages/core/lib'
      # ... 其余 packages/*/lib
    # DSH 默认 ignored 含 '**/.*'，而跨出 profile 目录的相对路径形如 '../../../packages/...'，
    # 会因 '..' 以点号开头被误判为隐藏路径忽略，因此必须显式覆盖 ignored。
    ignored: ['**/node_modules', 'cache', 'data']
```

仅在首次启动或修改了 `hmr`、`scripts/dev-run.mjs` 等启动期配置时才需要重启进程。Windows PowerShell 下后台运行与停止：

```powershell
# 后台启动（日志输出至 .dsh-dev/）
Start-Process node -ArgumentList 'scripts/dev-run.mjs' -WindowStyle Hidden `
  -RedirectStandardOutput '.dsh-dev/dev.out.log' -RedirectStandardError '.dsh-dev/dev.err.log'

# 按端口停止
Get-NetTCPConnection -LocalPort 3100 -State Listen | ForEach-Object { Stop-Process -Id $_.OwningProcess -Force }
```

### 验证模型网关兼容性

Super-110 依赖上游模型网关的四项能力：流式 `usage` 返回、Tool Calling、`response_format: json_schema`（Worker 结构化报告）以及 `reasoning_effort`（Super 关闭思考以降低回话延迟）。可通过脚本一键核验：

```sh
SUPER110_LLM_API_KEY=… node scripts/verify-gateway.mjs
```

未设置密钥时脚本输出 `SKIP` 并以退出码 `0` 结束。对于推理开关，脚本仅硬性断言 `off` 时 `reasoning_tokens === 0`（简单问题在 `high` 档位下模型也可能自行跳过思考）。

### 常见问题

1. **`@deepseek-ai/*` 版本门禁报错**：该命名空间下的新版通常发布在 `next` 或 `alpha` dist-tag，`latest` 仍指向旧线。安装或声明依赖时必须显式写清当前 `dsh --version` 对应的版本号（例如 `0.2.3-alpha.3`）。
2. **`dsh plugin add` 安装后插件未生效**：若依赖包含安装期构建脚本（如 `protobufjs`、`@google/genai`）并被 pnpm 的 `allowBuilds` 拦截，包虽落盘但不会写入 profile 的 `bundles`。在 profile 的 `pnpm-workspace.yaml` 中放行对应包，或手动将其补入 profile `package.json` 的 `dsh.profile.bundles` 即可。

## 文档

- 架构与设计：[架构说明](docs/architecture.md) · [实现状态与排障记录](docs/STATUS.md) · [早期设计计划](docs/plans/2026-11-08-super-110-superagent-qq-bot.md)
- 部署指南：[裸机部署](docs/deploy.md) · [Docker 容器部署](docs/deploy-docker.md)
- 扩展开发：[新增接入平台（Source）](docs/cookbook-add-source.md) · [新增工具](docs/cookbook-add-tool.md)
