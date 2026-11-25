import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { BOT_ID_PATTERN, claimSettingsSection } from '@super110/core'
import { NEARBOT_KIND, NearBotSource, type Credentials } from './source.ts'

export const name = 'super110-nearbot'
export const inject = ['super110', 'tools']

export interface Config {
  instances: (Credentials & { id: string; botId: string })[]
}

export const Config: Schema<Config> = Schema.object({
  instances: Schema.array(Schema.object({
    id: Schema.string().pattern(/^[^/:\s]+$/).required(),
    botId: Schema.string().pattern(BOT_ID_PATTERN).required(),
    url: Schema.string().description('NearBot URL').required(),
    token: Schema.string().role('secret').pattern(/^[a-f0-9]{64}$/).required(),
  })).default([]),
})

export function apply(ctx: Context, config: Config): void {
  const tokens = new Set<string>()
  for (const { token } of config.instances) {
    if (tokens.has(token)) throw new Error('Each NearBot instance needs a distinct bridge token')
    tokens.add(token)
  }
  claimSettingsSection(ctx, {
    id: NEARBOT_KIND, title: 'NearBot', group: '适配器', order: 24, entries: [name],
  })
  ctx.effect(() => ctx.super110.registerSource({
    kind: NEARBOT_KIND,
    create: (instance, raw, host) => new NearBotSource(instance, raw as Credentials, host),
  }))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'super110_nearbot_request_approval',
    description: '在当前 Bot 的 NearBot Inbox 创建一项人工审批提议。不执行提议的操作。',
    parameters: {
      title: { type: 'string', required: true, description: '审批标题' },
      body: { type: 'string', required: true, description: '拟进行的操作、原因和影响' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute({ title, body }, exec) {
      const source = ctx.super110.sourceForSession(String(exec?.agent?.id ?? ''), NEARBOT_KIND)
      if (!(source instanceof NearBotSource)) return { ok: false, message: 'No unambiguous NearBot connection for this session.' }
      try {
        return { ok: true, id: await source.requestApproval(String(title ?? ''), String(body ?? '')) }
      } catch (error: unknown) {
        return { ok: false, message: error instanceof Error ? error.message : 'NearBot approval failed' }
      }
    },
  })))
  for (const { id, botId, url, token } of config.instances) {
    ctx.effect(() => {
      const service = ctx.super110
      let disposed = false
      void service.startSource(NEARBOT_KIND, id, { url, token }, botId).catch((error: unknown) => {
        if (!disposed) console.error('[super110/nearbot] failed to start:', error)
      })
      return async () => {
        disposed = true
        await service.stopSource(NEARBOT_KIND, id)
      }
    })
  }
}
