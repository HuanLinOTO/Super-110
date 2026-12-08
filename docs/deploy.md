# 部署

## 硬前提

- DeepSeek Harness 运行时（本仓按 `0.2.3-alpha.3` 开发，`dsh --version` 说了算）与 Node.js `^24.22.3 || >=26.13.1`；
- 一条 OpenAI 兼容的对话 provider（实测 New API 部署 + `GLM5.2N`）——就是 `llm-pi-ai` 里的一条普通声明，和 dsh 自带的 provider 平级；
- 一个 OneBot v11 实现（实测 SnowLuma 1.14.22，正向 WS）；
- 图片生成另需一个图像接口（通常与对话 provider **不同 host**）。

## 一、装包

每个包都是独立 bundle，逐个挂：

```sh
export DSH_HOME=/srv/super110-dsh        # 独立 DSH_HOME，别和别的实例共用
dsh plugin --profile prod add @super110/core
dsh plugin --profile prod add @super110/adaptor-onebot
dsh plugin --profile prod add @super110/tool-md2img
dsh plugin --profile prod add @deepseek-ai/dsh-web-app@0.2.3-alpha.3
```

或一次装全部：`dsh plugin --profile prod add @super110/bundle`。

**版本必须钉死**：`@deepseek-ai/*` 的 `latest` 是旧线，裸写包名会被 dsh 的版本门禁拒绝。

## 二、凭据

配置里只出现**环境变量名**，不出现密钥：

```sh
export SUPER110_LLM_API_KEY=…      # 对话 provider
```

## 三、组合配置

写在 `$DSH_HOME/profiles/prod/cordis.patch.yml`。**按 id 覆写会整块替换 config，必须重述全部键。**

```yaml
- id: llm-pi-ai
  config:
    providers:
      newapi:                          # 名字随你起：这只是一条普通 provider
        api: openai-completions
        baseURL: https://your-gateway.example/v1
        apiKeyEnv: SUPER110_LLM_API_KEY
        compat:
          thinkingFormat: deepseek
          supportsReasoningEffort: true
          supportsUsageInStreaming: true
          maxTokensField: max_tokens
        defaultContextWindow: 1000000
        defaultMaxTokens: 32768
        models:
          - id: GLM5.2N
            contextWindow: 1000000
            maxTokens: 32768
            input: [text, image]
            reasoningEfforts: { off: none, low: low, high: high }

- id: agent-default-model
  config: { provider: newapi, model: GLM5.2N }

- id: super110-core
  config:
    # …重述全部键…
    owners: ['你的QQ号']
    # allowlist：只回应名单里的会话；denylist：名单之外都回应
    listenMode: 'allowlist'
    # 群和私聊写在一张表里：全写地址就只开这一个会话，只写 id 就是每个平台都算
    listen:
      - 'onebot:default:group:群号'
      - 'onebot:default:private:你的QQ号'
      - 'github:default:issue:owner/repo#12'
    # 只有管理员（群 owner/admin 或上面的 owners）能叫醒机器人的群
    adminOnlyGroups: []
    # 叫醒时带回前几句，0 表示不带（省一次平台往返）
    leadUpCount: 8
    # 没有第二个发信名单：能发到哪就是上面这两张表
    # 机器人自称；人设里的 {{name}} 会换成它
    botName: '十一灵'
    # 非空则替换内置人设
    persona: ''
    workerReasoningEffort: 'high'
```

`listenMode` / `listen` / `adminOnlyGroups` **只存在这一处**。改它们不必手改文件：WebUI 左侧栏 →「十一灵」→ 右上角齿轮 →「机器人」分区，保存后写回的就是这个 `cordis.patch.yml`（走 dsh 的 `configEditor`：该行 schema 校验 → 文件锁 → 原子写 → 触发那一行重载）。代价是保存时 `super110-core` 会重启一次，会话本身持久化，历史不丢。

这块以前在 `storages/super110_listen.json` 里存过第二份，已经删掉了 —— 同一个问题有两个答案时，只写一边的人就开始怀疑人生。

```
- id: super110-onebot
  disabled: false
  config:
    # forward：我们连 OneBot 实现；reverse：我们开端口等它连过来
    mode: forward
    endpoint: ws://127.0.0.1:3001
    token: …
    selfId: '机器人QQ号'
    reconnectDelayMs: 5000
    requestTimeoutMs: 15000
    minSendIntervalMs: 800

# reverse 模式下改成：
#   mode: reverse
#   reverse: { host: 127.0.0.1, port: 3002, path: /onebot }
# 并在 OneBot 实现侧配成反向 WS 连 ws://127.0.0.1:3002/onebot，带同一个 token。
# 端口要和 OneBot 实现自己的正向端口错开。

其余平台各占一行，形状完全一样——翻到 `packages/adaptor-<平台>/cordis.patch.yml` 看字段，或在设置页「适配器」分区里填。全部默认 `disabled: true`，因为一个半配置的行会拿着被拒绝的凭据永远重连，比不连更吵。

```
# 出站连接，NAT 后面也能跑
- id: super110-telegram
  disabled: false
  config: { token: <BotFather 给的 token> }

- id: super110-matrix
  disabled: false
  config: { homeserverUrl: https://matrix.org, accessToken: <…> }

- id: super110-slack
  disabled: false
  config: { botToken: xoxb-…, appToken: xapp-… }

- id: super110-discord
  disabled: false
  config: { token: <Bot token> }   # 还要在开发者后台手动开 MESSAGE_CONTENT，否则正文是空的

- id: super110-dingtalk
  disabled: false
  config: { clientId: …, clientSecret: …, robotCode: ding… }

# QQ 官方机器人：身份是 openid，不是 QQ 号。owners 和 listen 里填的也是 openid。
- id: super110-qqbot
  disabled: false
  config: { appId: …, clientSecret: … }

# 企业微信智能机器人：不需要公网。botName 填机器人在群里的显示名，
# 群里 @ 是纯文本，没有这个名字群消息永远不算叫它。
- id: super110-wecom
  disabled: false
  config: { botId: …, botSecret: …, botName: 十一灵 }

# GitHub：用的是**人的账号**，评论会以这个账号的名义出现。
# 轮询 /notifications，所以不需要公网，延迟等于 pollIntervalMs。
- id: super110-github
  disabled: false
  config:
    token: ''               # 留空就借本机 gh 的凭据；要自己填就填 classic PAT
    repos: ['owner/repo']   # 主动盯这几个仓库；留空只跟通知走
    mention: ''             # 留空就用令牌所属账号的用户名；评论里 @ 它才回
    pollIntervalMs: 60000
```

`token` 留空时适配器跑一次 `gh auth token`，借 GitHub CLI 已经登录的那份凭据——一份凭据，不是两份。这台机器上 `gh` 装好登录过就可以什么都不填。想让它用另一个账号，填 `token`：它只出现在这个插件 spawn 的 `gh` 子进程环境里，你自己的 `gh` 不受影响。

`repos` 填了才主动，不填只跟通知。区别在你自己仓库里自己发的评论上：GitHub 不通知账号关于自己仓库自己动作的任何事，所以在自己的 issue 里 @ 机器人是叫不应的。填进 `repos` 之后每轮多一个 `/repos/o/r/issues?since=…` 请求，按 `updated_at` 找出动过的线程，再走和通知完全一样的那条路——同一份书签，同一条去重。

自建 classic PAT 就把五个 scope 一次勾齐，别等 CI 那一步才发现少一个：

| scope | 谁要 | 少了会怎样 |
|---|---|---|
| `repo` | 适配器 | 读不到 issue/PR、发不出评论，整个适配器停摆 |
| `notifications` | 适配器 | `/notifications` 的文档要求就是这个 scope。本机实测只有 `repo` 也能读，但那是实现细节，不赌 |
| `workflow` | `github` 工具 | 推改动到 `.github/workflows/` 被 GitHub 拒绝 |
| `read:org` | `github` 工具 | `gh` 读不到组织仓库的可见性、团队和成员 |
| `gist` | `github` 工具 | `gh gist` 全废 |

[这个链接](https://github.com/settings/tokens/new?scopes=repo,workflow,notifications,read:org,gist&description=Super-110)把这五项都勾好。

同一行还注册了一个 `github` 工具，参数就是 `gh` 命令行后面那串词：

```json
{ "args": ["pr", "list", "--repo", "owner/repo", "--json", "number,title,state"] }
```

子命令、flag、`--jq`、`gh api` 全部原样生效。参数是数组、不过 shell，所以评论正文里带 `;` 也只算一个参数。`timeout_ms` 默认 30 秒、上限 120 秒；`repo_dir` 指定在哪个检出里跑，省掉 `--repo`。

**前提**：那条 `SUPERVISOR_ALLOW` 里的 `github` 就是为它开的。router 默认看不见任何全局工具，这一个例外是因为 GitHub 的会话本身就是活儿：看一眼 PR 是回话的一部分，不该唤醒工人。

飞书默认走**长连接**，和别的平台一样不需要公网——在开放平台把「订阅方式」选成长连接就行，适配器自己去连。

```
- id: super110-feishu
  disabled: false
  config:
    mode: websocket           # 默认值；改成 callback 才需要公网地址
    appId: …
    appSecret: …
```

选 `callback` 的话，它会在 `127.0.0.1:8787/feishu/events` 上听 HTTP 推送，前面得有反代或内网穿透把公网地址指过去：

```
- id: super110-feishu
  disabled: false
  config:
    mode: callback
    appId: …
    appSecret: …
    verificationToken: …      # 留空会 warn：任何能打到该地址的推送都会被接受
    listenHost: 127.0.0.1
    listenPort: 8787
    callbackPath: /feishu/events
```

多个平台可以同时挂。**听力名单要写 `platform:id`**，否则两个平台上同号的会话会被当成同一个地方——`telegram:10001` 与裸的 `10001` 是两条不同的规则。分隔符用冒号而不是斜杠，因为 GitHub 的会话 id 自带斜杠（`owner/repo#12`），按斜杠切会把 `owner` 当成平台名。

- id: super110-panel
  config:
    path: /super110
    sseIntervalMs: 2000
    endedLimit: 20
```

## 三¾、本地 dev 实例加一个新包

`.dsh-dev/profiles/dev/` 是独立的 DSH_HOME，它加载哪些包**只看 `package.json` 里的 `dsh.profile.bundles`**。`cordis.patch.yml` 是覆盖层：它改已有行的配置、把行 disabled，但**加不了新包**——写进去的陌生 id 会被静默忽略。

所以新包要三步，缺一步就是「改完没有任何反应」：

```
1. .dsh-dev/profiles/dev/package.json  dependencies 里加 link:D:/…/packages/<leaf>
2. 同一个 package.json 的 dsh.profile.bundles 里加 '@super110/<leaf>'
3. cd .dsh-dev/profiles/dev && pnpm install
```

`pnpm link:dev` 只做第一步的 link，不维护 bundles 列表。三步做完重启，验证方式是最直接的：这个包在 `stateDir` 下该建的目录建出来没有。

## 四、起

开发时用启动器，别手打密钥——它从 `<DSH_HOME>/.credentials.yaml` 的 `refs:` 读，转成环境变量再拉起实例：

```sh
node scripts/dev-run.mjs                  # 后台，日志在 <DSH_HOME>/dev.out.log
node scripts/dev-run.mjs --foreground     # 前台
```

`refs:` 的每个键就是插件 `apiKeyEnv` 要的名字（`SUPER110_LLM_API_KEY`；图片那把由图片插件自己的设置页管），所以密钥只存在 profile 目录里，从不进仓库或 shell 历史。

**改完代码只跑 `pnpm run build`，不用重启。** 原生 HMR 会原地换掉插件（pid 不变、`dsh web:` 的 token 不变）。三样要同时到位，缺一条都是静默失效：

1. `scripts/dev-run.mjs` 带 `--expose-internals`（已带）——没有它 `@deepseek-ai/dsh-hmr` 的构造函数直接抛错，而 profile 里那行**照旧存在**。
2. `root` 写**真实目录**（chokidar 5 不支持 glob）。
3. 覆盖 `ignored`，去掉默认的 `**/.*` —— DSH 拿「相对 profile 目录」的路径去匹配它，profile 之外的模块算出来是 `../../../packages/…`，`..` 以点开头就被当成隐藏路径吃掉了。

```yaml
- id: hmr
  config:
    root: ['/abs/path/to/repo/packages']
    ignored: ['**/node_modules', 'cache', 'data']
```

这两行只在**进程启动时**读，改完重启一次；别在线编辑 `- id: hmr` 本身（会重载 HMR 自身，之后 `applicationReady` 永久 pending，一切变更静默丢弃）。判定热替换只看两样：pid 不变 + `dsh web:` 从头到尾只有一条。

生产则直接：

```sh
dsh --profile prod --no-open
```

起来后确认三件事：

1. 日志有 `[super110/onebot/default] info: connected to ws://…`
2. `$DSH_HOME/sessions/` 下有 `session.v4.jsonl.zstd`（Super 会话持久化）
3. `http://127.0.0.1:3080/super110` 打得开（票据面板）

## 四¾、worker 是 PTC，router 不是

`@super110/core` 的 bundle patch 里定义了两个 `@super110/preset` 行；worker 在自己的 scope 里挂 `@deepseek-ai/dsh-tool-registry-ptc`，router 刻意不用 PTC：

- `super110-router`（`superAgentPreset`，默认）：只读文件、检索、召回、出图、出卡片；**没有 shell，没有写文件**；
- `super110-worker`（`workerAgentPreset`，默认）：shell + 文件全开 + 出图 + `@super110/worker-prompt`；**没有任何发送工具**。

`worker-prompt` 是工人读到的那段 YAGNI 干活准则（`super110:work-rules`，8 条：只做被要求的那一件、信息不足按假设推进、最小改动、看懂到能动手就停、只验改动那条路径、不碰无关代码、报告只写结论、做不到就说做不到；交付格式也在这里）。它在预设里而不在任务文本里——「该做多少」是工人的属性，不是某一单的属性。

md2img / worker-prompt 由这两个预设挂载，**都不进 profile 的 bundles，但都必须留在 profile 的 dependencies 里**，否则预设解析不到包名，整个预设 broken（所有派单一起失败，且 stdout 没有一行日志）。

同一条规则也管 PTC root 与压缩那三个包：`dsh-tool-registry-ptc`、`dsh-compaction-basic` / `dsh-command-compact` / `dsh-compaction-tool-result-pruner` 同样要写进 profile 的 `dependencies`（pin 到运行时版本）。web-app 把这三条 host 行 `disabled` 了——压缩后端归预设所有——而 pnpm 只把它们装在 web-app 自己的 node_modules 里，profile 根目录解析不到，预设照样 broken。`deploy/profile/package.json` 已经列好。

图片生成不归这个仓库：`generate_image` 由 profile 挂的图片插件提供（本仓用 `dsh-neartoken`，模型在 Settings → NearToken → Image generation 里逐个开）。它是全局工具，worker 白捡；router **没有它，也不该有**——「给我画一张」是一件活，走派单，和别的活一样。**同一个工具名只能有一个注册者**：自建的 `@super110/tool-image-gen` 就是撞名删掉的。

**预设绑定在会话创建时**：换 `superAgentPreset` 只对之后新建的会话生效，已有会话保留它出生时的组装。要强制切换就换 `SUPER_SESSION_ID` 或删掉那个会话。

## 五、和同一个 QQ 号上的其他机器人共存

同一个 OneBot 账号可以被多个客户端连接，但**两个机器人都监听同一个群就会各回一次**。

Super-110 侧把共存的群列进黑名单（`listenMode: 'denylist'` + `listen`），或只列自己要听的群；对端机器人（例如 koishi 里的 chat110）也要配它自己的名单，把 Super-110 的群排除掉。两边都收紧之后才谈得上共存。

## 六、开 md2img 的渲染后端

`md2img` 用 Playwright 的 Chromium 渲染：

```sh
pnpm add playwright
npx playwright install chromium
```

没装也能加载插件，只是调用时返回一条明确的错误说明怎么装 —— 而不是在挂载时崩掉。

面板的**浏览器半包**用 tsdown 打包（`tsc -b` 产出的「一源一文件 ESM」不是 client-modules 要的形态）：

```sh
pnpm --filter @super110/panel run build     # tsc -b（服务端）+ tsdown（lib/client.js）
```

装进 profile 后，GUI 左侧栏会多一个「十一灵」入口；不装浏览器半包也还有 `/super110` 那张单页。

## 排障

| 现象 | 原因 |
|---|---|
| `startup failed: N required plugins did not activate` | 缺服务。看日志里的 Missing services 表，通常是 `credentials` 或 `webServer` |
| `installation rejected: … incompatible with dsh` | 装到了 `latest` 旧线，钉版本重装 |
| 装上了但插件不生效 | `dsh plugin add` 被 pnpm 的 `allowBuilds` 拦成「半装」：包进了 dependencies 没进 `bundles`。放行后重装，或手工补 `dsh.profile.bundles` |
| `ENOENT … realpath` 于 workspace | `workspaceRegistry.create` 不会建目录（core 已修） |
| `listen EADDRINUSE` | 端口被别的实例占着；给每个实例配独立端口 |
| 机器人对每条消息都回两次 | 同一账号上还有另一个机器人在监听同一个群 |
| 日志有 `super boundary: none of the work tools are present` | 这个 `DSH_HOME` 没有默认 agent preset，默认组装里**本来就没有** bash / fs / web。看它上面那行 `tools available in this deployment: …` 才是真实工具面 |
| worker 什么活都干不了 | `super110-worker` preset 没装载：确认 profile 里那行 `@super110/preset` 存在，且 `tool-fs` / `tool-pwsh` 等包能解析 |
| 派单一律失败，日志里又什么都没有 | 预设里某个 `name:` 解析不到：它的包不在 profile 的 `dependencies` 里，`mountPreset` 直接 throw，整个预设 broken，而这条失败**只走 `logger.warn`，不进 stdout**。把包 `link:` 进 profile 的 dependencies 再 `pnpm install`（别顺手加进 `bundles`） |
