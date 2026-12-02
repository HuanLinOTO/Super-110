import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { BOT_ID_PATTERN, claimSettingsSection, errorMessage } from '@super110/core'
import { BUNDLED_ADAPTORS, NearBotControl, type CatalogAdaptor } from './control.ts'
import { installMemory, installOwnedWorkerMemory } from './memory.ts'
import { dshHome, presentFileTool } from './present.ts'
import { NEARBOT_KIND, NearBotSource, nearBotFactory, presentationSource, sessionSource, type Credentials } from './source.ts'
import { jsonOutput } from './tool-output.ts'
import { registerWakeTools } from './wake-tools.ts'

export const name = 'super110-nearbot'
export const inject = ['super110', 'tools', 'agents', 'subagents']

export interface Config {
  instances: (Credentials & { id: string; botId: string })[]
  nearbot?: Credentials | undefined
  /** Adaptors reported to NearBot Control in the runtime catalog. */
  adaptors: CatalogAdaptor[]
}

const url = Schema.string().description('NearBot URL').required()
const token = Schema.string().role('secret').pattern(/^[a-f0-9]{64}$/).required()

export const Config: Schema<Config> = Schema.object({
  instances: Schema.array(Schema.object({
    id: Schema.string().pattern(/^[^/:\s]+$/).required(),
    botId: Schema.string().pattern(BOT_ID_PATTERN).required(),
    url,
    token,
  })).default([]),
  nearbot: Schema.union([Schema.const(undefined), Schema.object({ url, token })]),
  adaptors: Schema.array(Schema.object({
    id: Schema.string().pattern(/^[a-z][a-z0-9-]*$/).required(),
    name: Schema.string().required(),
  })).default(BUNDLED_ADAPTORS.map((adaptor) => ({ ...adaptor }))).description('运行时目录中上报给 NearBot Control 的适配器'),
})

export function apply(ctx: Context, config: Config): void {
  const tokens = new Set<string>()
  for (const { token } of config.instances) {
    if (tokens.has(token)) throw new Error('Each NearBot instance needs a distinct bridge token')
    tokens.add(token)
  }
  if (config.nearbot !== undefined &&
      (tokens.has(config.nearbot.token) || config.instances.some(({ id }) => id.startsWith('control-')))) {
    throw new Error('NearBot control requires a distinct token and reserves the control- instance prefix')
  }
  claimSettingsSection(ctx, {
    id: NEARBOT_KIND, title: 'NearBot', group: '适配器', order: 24, entries: [name],
  })
  ctx.effect(() => ctx.super110.registerSource(nearBotFactory()))
  registerWakeTools(ctx)
  ctx.effect(() => ctx.super110.useBots((bot) => {
    let removeMemory: (() => void) | undefined
    const stop = bot.useSuperAgent((scope) => {
      removeMemory?.()
      removeMemory = installMemory(scope, () => {
        const source = bot.sourceForResident(NEARBOT_KIND)
        return source instanceof NearBotSource ? source.memoryAccess : undefined
      })
    })
    const stopWorkers = installOwnedWorkerMemory(ctx, () => bot.session.peek(),
      (agent) => sessionSource(ctx.super110, agent.id)?.memoryAccess)
    return () => {
      stop()
      removeMemory?.()
      stopWorkers()
    }
  }))
  ctx.effect(() => ctx.tools.register(presentFileTool(async (input, sessionId, signal) => {
    const source = presentationSource(ctx.super110, sessionId)
    if (source === undefined) throw new Error('A current NearBot turn is required to present a file to the Bot chat')
    return source.presentFile(input, dshHome(), signal)
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'super110_nearbot_list_peers',
    description: 'List the other Bots in this NearBot workspace and their IDs.',
    parameters: {},
    output: jsonOutput,
    async execute(_args, exec) {
      const source = sessionSource(ctx.super110, String(exec?.agent?.id ?? ''))
      if (source === undefined) return { ok: false, message: 'No unambiguous NearBot connection for this session.' }
      try {
        return { ok: true, peers: await source.listPeers() }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'super110_nearbot_send_peer',
    description: 'Start a new plain-text request to another NearBot using its ID from super110_nearbot_list_peers. To answer an incoming peer request, use super110_reply instead.',
    parameters: {
      toBotId: { type: 'string', required: true, description: 'ID of the recipient for a new request.' },
      body: { type: 'string', required: true },
    },
    output: jsonOutput,
    async execute({ toBotId, body }, exec) {
      const source = sessionSource(ctx.super110, String(exec?.agent?.id ?? ''))
      if (source === undefined) return { ok: false, message: 'No unambiguous NearBot connection for this session.' }
      try {
        return { ok: true, ...await source.sendPeer(String(body ?? ''), { toBotId: String(toBotId) }) }
      } catch (error) {
        return { ok: false, message: errorMessage(error) }
      }
    },
  })))
  ctx.effect(() => ctx.tools.register(defineTool({
    name: 'super110_nearbot_request_approval',
    description: '在当前 Bot 的 NearBot Inbox 创建一项人工审批提议。不执行提议的操作。',
    parameters: {
      title: { type: 'string', required: true, description: '审批标题' },
      body: { type: 'string', required: true, description: '拟进行的操作、原因和影响' },
    },
    output: jsonOutput,
    async execute({ title, body }, exec) {
      const source = sessionSource(ctx.super110, String(exec?.agent?.id ?? ''))
      if (source === undefined) return { ok: false, message: 'No unambiguous NearBot connection for this session.' }
      try {
        return { ok: true, id: await source.requestApproval(String(title ?? ''), String(body ?? '')) }
      } catch (error: unknown) {
        return { ok: false, message: errorMessage(error) }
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
  const credentials = config.nearbot
  if (credentials !== undefined) {
    ctx.effect(() => {
      const warn = (message: string) => console.warn('[super110/nearbot/control]', message)
      const control = new NearBotControl(ctx.super110, credentials, warn, config.adaptors)
      void control.start().catch(() => warn('could not restore lifecycle state'))
      return () => control.stop()
    })
  }
}
