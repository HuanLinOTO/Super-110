import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { computerUseTool, Config as ComputerUseConfig, type Credential } from '@super110/computer-use'
import { errorMessage, renderUiInteraction, StandaloneWorkerAgent } from '@super110/core'
import { DesktopRelay } from './desktop-relay.ts'
import { installMemory } from './memory.ts'
import { presentFileTool } from './present.ts'
import { NEARBOT_KIND, NearBotBridge } from './source.ts'
import { jsonOutput } from './tool-output.ts'
import { NearBotWorker } from './worker.ts'

export const name = 'super110-nearbot-worker'
export const inject = ['agents', 'agentPresets', 'tools', 'permissionPresets', 'systemPrompt']
export interface Config {
  computerUse: ComputerUseConfig
  desktopStream: boolean
  vncPort: number
}

export const Config: Schema<Config> = Schema.object({
  computerUse: ComputerUseConfig.description('Computer Use'),
  desktopStream: Schema.boolean()
    .description('桌面串流')
    .comment('把 Worker 桌面经 NearBot 推给会话页查看')
    .default(true),
  vncPort: Schema.natural()
    .max(65535)
    .description('VNC 端口')
    .comment('沙盒内只监听回环的 x11vnc')
    .default(5900),
})

/** Control model-gateway credentials, refreshed before they expire. */
function gatewayCredential(bridge: NearBotBridge): Credential {
  let current: { token: string; refreshAt: number } | undefined
  let pending: Promise<string> | undefined
  return async (rejected) => {
    if (current !== undefined && current.token !== rejected && Date.now() < current.refreshAt) return current.token
    pending ??= bridge.modelToken().then(({ token, expiresIn }) => {
      current = { token, refreshAt: Date.now() + expiresIn * 800 }
      return token
    }).finally(() => { pending = undefined })
    return pending
  }
}

export function apply(ctx: Context, config: Config): void {
  const { NEARBOT_URL: url, NEARBOT_WORKER_TOKEN: token, NEARBOT_SESSION_ID: sessionId, DSH_HOME: home } = process.env
  if (!url || !token || !sessionId || !home) throw new Error('NearBot Worker runtime environment is incomplete')
  delete process.env.NEARBOT_WORKER_TOKEN
  const bridge = new NearBotBridge({ url, token })
  let interactions = 0
  const computerUse = computerUseTool(config.computerUse, {
    baseURL: bridge.origin + '/v1',
    credential: gatewayCredential(bridge),
    outputDir: join(home, 'worker-workspace', 'screenshots'),
    // Every run becomes Worker evidence on its own, so a verified interactive
    // result never depends on the Worker remembering to publish it.
    async record(run) {
      const { name, body } = renderUiInteraction(++interactions, run)
      try {
        await worker.artifact(name, body)
        if (run.status === 'completed') await worker.presentFile(run.screenshot, home)
      } catch (error) {
        warn('could not publish UI interaction evidence: ' + errorMessage(error))
      }
    },
  })
  const agent = new StandaloneWorkerAgent(ctx, sessionId, join(home, 'worker-workspace'), {
    sourceKind: NEARBOT_KIND, summary: 'NearBot Worker command',
  }, (scope) => {
    installMemory(scope, () => (operation, signal) => bridge.memory(operation, signal))
    scope.tools.register(computerUse)
    scope.tools.register(presentFileTool(async ({ path }, agentId, signal) => {
      if (agentId !== sessionId || path === undefined) throw new Error('A file path from this Worker Session is required')
      return worker.presentFile(path, home, signal)
    }, true))
    scope.tools.register(defineTool({
      name: 'super110_nearbot_artifact',
      description: 'Publish a UTF-8 text artifact to the Worker Session. Use a descriptive filename, e.g. findings.md.',
      parameters: {
        name: { type: 'string', required: true },
        body: { type: 'string', required: true },
      },
      output: jsonOutput,
      async execute({ name, body }) {
        try {
          await worker.artifact(name, body)
          return { ok: true }
        } catch (error) {
          return { ok: false, error: errorMessage(error) }
        }
      },
    }))
  })
  const warn = (message: string) => console.warn('[super110/nearbot/worker]', message)
  const relay = config.desktopStream
    ? new DesktopRelay({ origin: bridge.origin, token, sessionId, vncPort: config.vncPort, warn })
    : undefined
  const worker = new NearBotWorker(bridge, sessionId, (body, publish, signal, step, milestone) =>
    agent.run(body + '\n\n完工汇报请逐项列出实质性结论及对应证据（文本产物名、上传文件 ID、链接或实际运行的命令及结果）；未做的检查要明确说明。需要交付的文件先用 super110_nearbot_present_file 上传，供 Bot 查验的文本证据用 super110_nearbot_artifact 发布，不要只贴沙盒路径或自述命令成功。', publish, signal, step, milestone), warn)
  ctx.effect(() => {
    void worker.start()
    void relay?.start()
    return async () => {
      await relay?.stop()
      await worker.stop()
      await agent.dispose()
    }
  })
}
