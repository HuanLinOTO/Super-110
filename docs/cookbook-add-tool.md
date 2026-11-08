# Cookbook：加一个工具

目标：给 worker 加一项能力，或给 Super 加一个**不干活**的工具。

## 先问：它属于哪一侧

| 工具做什么 | 挂给谁 | 为什么 |
|---|---|---|
| 查资料、跑命令、读写文件、抓网页 | **worker** | 这些是活 |
| 生成图片（`generate_image`） | 两侧 | 画图是产出，不是呈现 |
| 把 markdown 渲染成图（`md2img`） | **只有 Super** | 这是呈现，而 Super 是唯一面对人的 |
| 发消息（`super110_reply`） | **只有 Super** | 唯一出站口 |

给 Super 加一个干活工具，就是在拆掉这个项目唯一的边界。

## 写一个 worker 工具

最简单的形态：一个独立包，在 `apply` 里全局注册。

```ts
import { defineTool } from '@deepseek-ai/dsh-tools'

export const name = 'super110-tool-example'
export const inject = ['tools']

export function apply(ctx: Context, config: Config): void {
  ctx.effect(() =>
    ctx.tools.register(
      defineTool({
        name: 'example_tool',
        description: '对模型可见的一句话：什么时候该用、什么时候别用。',
        timeoutMs: 60_000,
        parameters: {
          query: { type: 'string', required: true, description: '要查什么。' },
        },
        output: {
          schema: { type: 'json' },
          render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
        },
        async execute(args) {
          // 业务上的「不理想」放进返回值，基础设施失败才 throw。
          return { ok: true, result: await lookUp(args.query) } as unknown as JsonValue
        },
      }),
    ),
  )
}
```

### 三条硬规矩

1. **返回值必须是 `JsonValue`**。`Record<string, unknown>` 不兼容，需要 `as unknown as JsonValue`。
2. **业务失败放规范值里**（`{ ok: false, reason, message }`），基础设施故障才 throw —— 前者模型能据此改策略，后者只能重试。
3. **`execute` 的第二个参数是 `exec`，其中 `exec.signal` 是取消通道**。长跑工作要 observe 它；但也**只** observe 它用来中断自己的等待，不要把工作的生命周期绑在它上面（那正是 worker 会跟着 turn 一起死的成因）。

## 挂给 worker

把包名加进 `super110-worker` preset 的 `plugins` 列表（在 `packages/core/cordis.patch.yml`）：

```yaml
- id: super110-worker-preset
  name: '@deepseek-ai/dsh-agent-preset'
  config:
    id: super110-worker
    plugins:
      - name: '@deepseek-ai/dsh-tool-bash'
      - name: '@super110/tool-example'      # ← 这里
```

全局注册的工具在 preset 里也能看到；写进 preset 是为了让 worker 的组装自解释。

## 挂给 Super

在 `Orchestrator` 的 `installTools` 里注册，跟 `super110_reply` 一样走 agent scope：

```ts
installTools: (agentCtx) => {
  agentCtx.tools.register(replyTool({ … }))
  agentCtx.tools.register(mySuperTool({ … }))
}
```

## 若工具需要 `ctx` 之外的东西

注入它，别去摸全局：

```ts
export const inject = ['tools', 'webServer']   // 缺了就整个插件不激活，而不是半启动
```

拿**可选**服务用 `ctx.get('name')`，并处理 `undefined` —— 未 inject 直接访问 `ctx.webServer` 会抛，而 `apply` 里抛错会让整个插件（包括它的兄弟功能）一起不激活。

## 测什么

- 参数校验：缺必填、超范围；
- 「不理想但正常」的分支返回规范值而不是抛；
- 真正的基础设施失败抛出来；
- 长任务尊重 `exec.signal`；
- 用注入的 HTTP / 进程替身，不打真实服务。
