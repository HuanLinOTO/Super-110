import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import Schema from '@deepseek-ai/schemastery'
import { StandaloneWorkerAgent } from '@super110/core'
import { installMemory } from './memory.ts'
import { presentFileTool } from './present.ts'
import { NearBotBridge } from './source.ts'
import { NearBotWorker } from './worker.ts'

export const name = 'super110-nearbot-worker'
export const inject = ['agents', 'agentPresets', 'tools', 'permissionPresets', 'systemPrompt']
export const Config = Schema.object({})

export function apply(ctx: Context): void {
  const { NEARBOT_URL: url, NEARBOT_WORKER_TOKEN: token, NEARBOT_SESSION_ID: sessionId, DSH_HOME: home } = process.env
  if (!url || !token || !sessionId || !home) throw new Error('NearBot Worker runtime environment is incomplete')
  delete process.env.NEARBOT_WORKER_TOKEN
  const bridge = new NearBotBridge({ url, token })
  const agent = new StandaloneWorkerAgent(ctx, sessionId, join(home, 'worker-workspace'), (scope) => {
    installMemory(scope, () => (operation, signal) => bridge.memory(operation, signal))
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
      output: {
        schema: { type: 'json' },
        render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
      },
      async execute({ name, body }) {
        try {
          await worker.artifact(name, body)
          return { ok: true }
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : 'Artifact upload failed' }
        }
      },
    }))
  })
  const warn = (message: string) => console.warn('[super110/nearbot/worker]', message)
  const worker = new NearBotWorker(bridge, sessionId, (body, publish, signal, step, milestone) =>
    agent.run(body + '\n\n完工汇报请逐项列出实质性结论及对应证据（文本产物名、上传文件 ID、链接或实际运行的命令及结果）；未做的检查要明确说明。需要交付的文件先用 super110_nearbot_present_file 上传，供 Bot 查验的文本证据用 super110_nearbot_artifact 发布，不要只贴沙盒路径或自述命令成功。', publish, signal, step, milestone), warn)
  ctx.effect(() => {
    void worker.start()
    return async () => {
      await worker.stop()
      await agent.dispose()
    }
  })
}
