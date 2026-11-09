# Super-110

> **Super** 取自 Super Agent：不是「超级」，是**上级**——与 sub 相对，它位于调度层，负责管理与派发 SubAgent。
> **110** 是机器人名：十一个「灵」，简称**十一灵**。

一个跑在 DeepSeek Harness 上的 QQ 聊天机器人。它的核心是分工，而不是更聪明的单体：

- **Super** 只做四件事：收消息、判断要不要派活、回话、兜底。它不干活。
- **Worker** 在隔离的 SubAgent 里做长任务，上下文互不污染。
- 用户随时插话都能立刻得到回复：Super 的 turn 被打断，但 worker 在后台照跑。
- 全部群共享同一个 Super 上下文，但每个 worker 都拿到足够的会话信息（平台 / 群 / 用户）。

## 为什么这样切

单个 ReAct 循环撑不住「连续 / 高效 / 主动 / 持久」这四条。要同时满足它们，及时回复的人与长任务执行的活必须是**两条命**。

## 仓库结构

```
packages/
├── core/            @super110/core            编排层：ctx.super110、Super 会话、派发、票据、调度、Watchdog
├── adaptor-onebot/   @super110/adaptor-onebot   OneBot v11（正/反向 WS）+ mock 服务端
├── panel/           @super110/panel           WebUI 面板（票据 / 群策略 / 出站预览）
├── tool-md2img/     @super110/tool-md2img     markdown → 图片（仅 Super）
├── tool-image-gen/  @super110/tool-image-gen  图片生成（edits 真编辑优先）
└── bundle/          @super110/bundle          汇总 patch，一次挂载全部
```

DSH 已经有的能力一律不重造：bash / web / 浏览器 / 子代理 / 后台任务 / 会话检索 / spill / 压缩 / 待答问题 / 定时任务 / 面板组件，全部用现成包。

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
| `SUPER110_IMAGE_API_KEY` | 图片生成（与对话 key 是两把） |

两个边界值得单独记住：

| 字段 | 管什么 | 空值含义 |
|---|---|---|
| `listenMode` + `listenGroups` / `listenPrivate` | 名单是「只回应这些」还是「除了这些都回应」 | 白名单空＝什么都不听；黑名单空＝全都听 |
| `adminOnlyGroups` | 哪些群只有管理员能叫醒它 | 谁都能叫 |

听和说是同一张表。曾经有过第二个白名单 `sendTargets`，它一配就会让所有不在里面的群全哑掉，而解析目标的代码又不认识它列出来的那些会话——于是机器人干了活却一句话也发不出，日志里零报错。

## 文档

- [实现计划](docs/plans/2026-11-08-super-110-superagent-qq-bot.md)
- [架构](docs/architecture.md) · [部署](docs/deploy.md) · [实现状态与陷阱清单](docs/STATUS.md)
- 新增 Source：[cookbook-add-source.md](docs/cookbook-add-source.md) · 新增工具：[cookbook-add-tool.md](docs/cookbook-add-tool.md)
