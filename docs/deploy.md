# 部署

## 硬前提

- DeepSeek Harness 运行时（本仓按 `0.2.2-rc.1` 开发，`dsh --version` 说了算）；
- 一个 OpenAI 兼容的对话网关（实测 New API 部署 + `GLM5.2N`）；
- 一个 OneBot v11 实现（实测 SnowLuma 1.14.22，正向 WS）；
- 图片生成另需一个图像接口（通常与对话网关**不同 host**）。

## 一、装包

每个包都是独立 bundle，逐个挂：

```sh
export DSH_HOME=/srv/super110-dsh        # 独立 DSH_HOME，别和别的实例共用
dsh plugin --profile prod add @super110/core
dsh plugin --profile prod add @super110/source-onebot
dsh plugin --profile prod add @super110/tool-md2img
dsh plugin --profile prod add @super110/tool-image-gen
dsh plugin --profile prod add @deepseek-ai/dsh-web-app@0.2.2-rc.1
```

或一次装全部：`dsh plugin --profile prod add @super110/bundle`。

**版本必须钉死**：`@deepseek-ai/*` 的 `latest` 是旧线，裸写包名会被 dsh 的版本门禁拒绝。

## 二、凭据

配置里只出现**环境变量名**，不出现密钥：

```sh
export SUPER110_LLM_API_KEY=…      # 对话网关
export SUPER110_IMAGE_API_KEY=…    # 图像接口（与上面是两把）
```

## 三、组合配置

写在 `$DSH_HOME/profiles/prod/cordis.patch.yml`。**按 id 覆写会整块替换 config，必须重述全部键。**

```yaml
- id: llm-pi-ai
  config:
    providers:
      super110-gateway:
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
  config: { provider: super110-gateway, model: GLM5.2N }

- id: super110-core
  config:
    # …重述全部键…
    owners: ['你的QQ号']
    allowGroups: ['群号']
    allowPrivate: ['你的QQ号']
    # 只有管理员（群 owner/admin 或上面的 owners）能叫醒机器人的群
    adminOnlyGroups: []
    # 发信边界：channel:id。空 = 允许回 allowGroups / allowPrivate 内的会话
    sendTargets: ['group:群号', 'private:你的QQ号']
    # 非空则替换内置人设
    persona: ''
    superReasoningEffort: 'off'
    workerReasoningEffort: 'high'
```

`allowGroups` / `allowPrivate` 在这里只是**出生值**。改运行时不用动这个文件、也不用重启：
面板 `/super110` 的「群策略」三个框改完点保存即生效，并且写进 `storages/super110_listen.json`，
下次启动以它为准（启动日志会打一行 `listening boundary restored: N group(s), M private`）。
想退回配置文件的种子值，删掉那个 json 即可。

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

- id: super110-panel
  config:
    path: /super110
    sseIntervalMs: 2000
    endedLimit: 20

- id: super110-image-gen
  disabled: false
  config:
    endpoint: https://your-image-host.example
    apiKeyEnv: SUPER110_IMAGE_API_KEY
    model: gpt-image-2.5-flare
    editMode: edits
    # …其余键重述…
```

## 四、起

开发时用启动器，别手打密钥——它从 `<DSH_HOME>/.credentials.yaml` 的 `refs:` 读，转成环境变量再拉起实例：

```sh
node scripts/dev-run.mjs                  # 后台，日志在 <DSH_HOME>/dev.out.log
node scripts/dev-run.mjs --foreground     # 前台
```

`refs:` 的每个键就是插件 `apiKeyEnv` 要的名字（`SUPER110_LLM_API_KEY` / `SUPER110_IMAGE_API_KEY`），所以密钥只存在 profile 目录里，从不进仓库或 shell 历史。

**改完代码只跑 `pnpm run build`，不要重启。** 前提是 profile 里有这一行：

```yaml
- id: hmr
  config:
    root: ['/abs/path/to/repo/packages/*/lib']   # 必须绝对路径
```

带 `..` 的相对 glob 不行 —— 实测 `../../../packages/*/lib` 静默失效，绝对路径才行。

dsh 的 HMR 会重新导入变了的模块并重启受影响的插件行，进程与 WebUI token 都不变。少了这句 `root`（默认 `[]`），它只监听 composition 文件，`lib/` 的变化要等到下次重启才生效。**这一行只能改完重启一次**：在线编辑 `- id: hmr` 会让它重载自身，此后静默失效。

生产则直接：

```sh
dsh --profile prod --no-open
```

起来后确认三件事：

1. 日志有 `[super110/onebot/default] info: connected to ws://…`
2. `$DSH_HOME/sessions/` 下有 `session.v4.jsonl.zstd`（Super 会话持久化）
3. `http://127.0.0.1:3080/super110` 打得开（票据面板）

## 四¾、两个预设都是 PTC

`@super110/core` 的 bundle patch 里定义了两个 `@deepseek-ai/dsh-agent-preset` 行，都挂 `@deepseek-ai/dsh-tool-executor-ptc`：

- `super110-router`（`superAgentPreset`，默认）：只读文件、检索、召回、出图、出卡片；**没有 shell，没有写文件**；
- `super110-worker`（`workerAgentPreset`，默认）：shell + 文件全开 + 出图；**没有任何发送工具**。

md2img / image-gen 由这两个预设挂载，不进 profile 的 bundles——但**必须留着 profile 的 dependency**，否则 preset 解析不到包名。image-gen 的 endpoint 走环境变量：

```yaml
refs:
  SUPER110_IMAGE_API_KEY: '...'
  SUPER110_IMAGE_ENDPOINT: 'https://your-image-host/v1'
```

**预设绑定在会话创建时**：换 `superAgentPreset` 只对之后新建的会话生效，已有会话保留它出生时的组装。要强制切换就换 `SUPER_SESSION_ID` 或删掉那个会话。

## 五、和同一个 QQ 号上的其他机器人共存

同一个 OneBot 账号可以被多个客户端连接，但**两个机器人都监听同一个群就会各回一次**。

Super-110 侧用 `allowGroups` / `allowPrivate` 收紧；对端机器人（例如 koishi 里的 chat110）也要配它自己的白名单，把 Super-110 的群排除掉。两边都收紧之后才谈得上共存。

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
| worker 什么活都干不了 | `super110-worker` preset 没装载：确认 profile 里那行 `@deepseek-ai/dsh-agent-preset` 存在，且 `tool-fs` / `tool-pwsh` 等包能解析 |
