# Cookbook：加一个平台

目标：让 Feishu / GitHub / 任意平台接进来，**不改 core 一行**。

已经这么加过两次：`adaptor-onebot`（WebSocket，实现端推过来）和 `adaptor-telegram`（HTTP 长轮询，自己去问）。后者可以照着抄——它比前者短，而且带一个假 Bot API 服务端。

## 契约

```ts
// @super110/core
export interface Source {
  readonly kind: string        // 'feishu'
  readonly instance: string    // 'default'
  start(): Promise<void>
  stop(): Promise<void>
  deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt>
}
export interface SourceHost {
  ingest(event: InboundEvent): Promise<void>   // 上报；准入是 core 的事
  log(level, message, detail?): void
}
export interface SourceFactory {
  readonly kind: string
  create(instance: string, config: unknown, host: SourceHost): Source | Promise<Source>
}
```

**Source 收发都是它自己的能力**，`SourceHost` 只负责上报。这条边界保证回复不会绕回派发它的路由。

## 五步

### 1. 建包

```
packages/source-feishu/
├── package.json      # @super110/source-feishu，dsh.bundle.patch 指向自己的 patch
├── tsconfig.json     # 照抄 adaptor-onebot：paths: {} + references: [{path:'../core'}]
├── cordis.patch.yml  # - insert: [{ id: super110-feishu, name: '@super110/source-feishu', disabled: true }]
├── src/index.ts      # name / inject: ['super110'] / Config / apply
└── tests/*.spec.ts
```

### 2. 归一化

把平台事件翻成 `InboundEvent`。必须给 `eventId`（平台的稳定消息 id —— 幂等靠它），以及：

- `thread`：`{ source:'feishu', instance, channel:'chat', channelId, channelName? }`
- `sender`：`{ id, name, roles? }` —— `name` 只用于展示，**身份只认 id**
- `addressed`：这条消息是否在叫机器人（@、引用它的消息、私聊里的一切）
- `origin`：`sender.id === 机器人自己` 时必须是 `'bot'`，否则机器人会回答自己

### 3. 实现 deliver

```ts
async deliver(thread, message) {
  if (thread.source !== this.kind || thread.instance !== this.instance) {
    throw new Error('refusing to deliver to a thread this source does not own')
  }
  // 发文本、发附件（message.attachments 是本机路径）
  return { thread, messageId }
}
```

**必须自己校验 thread 归属**：跨平台误投比失败难查得多。

### 4. 注册

```ts
export const inject = ['super110']
export function apply(ctx, config) {
  if (config.endpoint === '') return                      // 空配置不启动，不进重连循环
  ctx.super110.registerSource({ kind: 'feishu', create: (instance, raw, host) => new FeishuSource(...) })
  ctx.effect(() => {
    void ctx.super110.startSource('feishu', 'default', config).catch(() => undefined)
    return () => ctx.super110.stopSource('feishu', 'default')
  })
}
```

### 5. 挂进组合

- 加进根 `tsconfig.json` 的 `references` 与 `tsconfig.base.json` 的 `paths`（**漏了 typecheck 就有盲区**）；
- 在 `packages/bundle/cordis.patch.yml` 里加一行（默认 `disabled: true`）。

## 不许做的事

- **不要在 source 里判断该不该回**。准入是 `ingest/gate.ts` 的事，且对所有源统一。两个源各自发明一套白名单，是「机器人为什么在这个群说话了」这类事故的来源。
- **不要找 agent 说话**。source 只上报，编排在 `Orchestrator`。
- **不要把平台富文本原样塞进 `text`**。展开成纯文本 + 占位符（`[图片]`、`[文件: x]`），附件信息放 `attachments`。
- **不要用一次性自增计数当 `eventId`**。重连重放时它不幂等。

## 测什么

参考 `packages/adaptor-onebot/tests`：

1. **归一化**：每种平台事件 → 期望的 `InboundEvent`，覆盖 `addressed` / `origin` 的边界；
2. **投递**：群/私聊走对 API、参数对、非零返回码要抛而不是假装成功；
3. **归属**：往别的源的 thread 投递必须抛；
4. 用**注入的 socket / HTTP 替身**，不打真实平台。
