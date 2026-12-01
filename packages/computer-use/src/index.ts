/**
 * `computer_use` — let a Worker operate a graphical Linux desktop.
 *
 * The tool hands one self-contained goal to a computer-use model (the OpenAI
 * Responses API with its built-in `computer` tool), performs the model's
 * actions on the X11 display with xdotool, and returns the model's report with
 * a final screenshot. It is a Worker tool: the router never sees it.
 *
 * A host that owns the model credential (the NearBot Worker) mounts the tool
 * itself through {@link computerUseTool} and supplies the endpoint and the
 * credential. The plugin form below is for deployments that configure both
 * directly.
 *
 * @module @super110/computer-use
 */

import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import Schema from '@deepseek-ai/schemastery'
import { X11Desktop, type Desktop } from './desktop.ts'
import { httpTransport, runComputerTask, type Credential, type ResponsesTransport } from './responses.ts'

export * from './actions.ts'
export * from './desktop.ts'
export * from './responses.ts'

export const name = 'super110-computer-use'

export const inject = ['tools']

export interface Config {
  /** Responses API root including `/v1`. Empty uses the host's model gateway. */
  baseURL: string
  /** Environment variable holding the API key. Empty uses the host's credential. */
  apiKeyEnv: string
  model: string
  reasoningEffort: 'low' | 'medium' | 'high'
  /** Model requests per tool call. */
  maxTurns: number
  maxOutputTokens: number
  /** Wall-clock budget for one tool call. */
  timeoutMs: number
  requestTimeoutMs: number
  display: string
  /** The XWD file Xvfb maps the screen to. */
  framebuffer: string
  width: number
  height: number
  browser: string
}

export const Config: Schema<Config> = Schema.object({
  baseURL: Schema.string()
    .description('接口地址')
    .comment('Responses API 根地址（含 /v1）；留空使用宿主提供的模型网关')
    .default(''),
  apiKeyEnv: Schema.string()
    .description('密钥环境变量')
    .comment('留空使用宿主签发的凭据')
    .default(''),
  model: Schema.string()
    .description('模型')
    .comment('支持 computer 工具的模型')
    .default('gpt-6.2-sol'),
  reasoningEffort: Schema.union(['low', 'medium', 'high'] as const)
    .description('推理强度')
    .default('medium'),
  maxTurns: Schema.natural()
    .min(1)
    .max(200)
    .description('最大轮数')
    .comment('一次调用内向模型发起的请求数上限')
    .default(40),
  maxOutputTokens: Schema.natural()
    .min(256)
    .max(32768)
    .description('单轮输出上限')
    .default(8192),
  timeoutMs: Schema.natural()
    .min(10_000)
    .description('调用超时')
    .comment('毫秒，一次工具调用的总时长')
    .default(900_000),
  requestTimeoutMs: Schema.natural()
    .min(5_000)
    .description('请求超时')
    .comment('毫秒，单次模型请求')
    .default(120_000),
  display: Schema.string()
    .description('X 显示')
    .default(':99'),
  framebuffer: Schema.string()
    .description('帧缓冲文件')
    .comment('Xvfb -fbdir 映射出的 XWD 文件，截图从这里读')
    .default('/dev/shm/super110-desktop/Xvfb_screen0'),
  width: Schema.natural()
    .min(320)
    .description('屏幕宽度')
    .default(1600),
  height: Schema.natural()
    .min(240)
    .description('屏幕高度')
    .default(900),
  browser: Schema.string()
    .description('浏览器')
    .comment('可执行文件路径')
    .default('/usr/local/bin/chromium'),
})

export interface ComputerUseHost {
  /** Used when `config.baseURL` is empty. */
  readonly baseURL?: string
  /** Used when `config.apiKeyEnv` is empty. */
  readonly credential?: Credential
  /** Where final screenshots are written. */
  readonly outputDir: string
  /** Injected in tests. */
  readonly desktop?: Desktop
  readonly transport?: ResponsesTransport
  /**
   * Called after every run that reached the model's own verdict, so the host
   * can keep the run as evidence. A failure here never fails the tool call.
   */
  readonly record?: (run: ComputerUseRun) => Promise<void>
}

export interface ComputerUseRun {
  readonly task: string
  readonly url?: string | undefined
  readonly status: 'completed' | 'blocked' | 'incomplete'
  readonly turns: number
  readonly actions: number
  readonly report: string
  readonly screenshot: string
}

function environmentCredential(variable: string): Credential {
  return async () => {
    const value = process.env[variable]?.trim()
    if (!value) throw new Error(`The computer-use API key variable ${variable} is not set`)
    return value
  }
}

/**
 * Build the `computer_use` tool.
 *
 * @param config - the resolved configuration.
 * @param host - endpoint, credential and output directory supplied by the host.
 * @returns a registry-ready tool definition.
 */
export function computerUseTool(config: Config, host: ComputerUseHost): ToolDefinition {
  const baseURL = config.baseURL.trim() || host.baseURL
  const credential = config.apiKeyEnv.trim() ? environmentCredential(config.apiKeyEnv.trim()) : host.credential
  if (host.transport === undefined && (baseURL === undefined || credential === undefined)) {
    throw new Error('computer_use requires a model endpoint and credential')
  }
  const transport = host.transport ?? httpTransport({ baseURL: baseURL!, credential: credential!, timeoutMs: config.requestTimeoutMs })
  const desktop = host.desktop ?? new X11Desktop({
    display: config.display,
    framebuffer: config.framebuffer,
    screen: { width: config.width, height: config.height },
    browser: config.browser,
  })
  let busy = false

  return defineTool({
    name: 'computer_use',
    description:
      `Operate this sandbox's graphical Linux desktop (${config.width}x${config.height}, Chromium) through a computer-use model. ` +
      'Use it only when a task needs a real browser UI: pages that require clicking through, visual checks, or sites without an API. ' +
      'Prefer shell and HTTP tools whenever they are sufficient. Give one self-contained goal with every detail the model needs; ' +
      'it cannot ask follow-up questions. The person can watch the desktop live. Returns the model report and the path of a final screenshot.',
    timeoutMs: config.timeoutMs + 30_000,
    parameters: {
      task: { type: 'string', required: true, description: 'The goal, written as a complete instruction including success criteria.' },
      url: { type: 'string', description: 'Optional http(s) page to open in Chromium before starting.' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const task = args.task.trim()
      if (task === '') return { ok: false, error: 'A task is required.' } as unknown as JsonValue
      if (args.url !== undefined && !/^https?:\/\/\S+$/iu.test(args.url)) {
        return { ok: false, error: 'url must be an http(s) address.' } as unknown as JsonValue
      }
      if (busy) return { ok: false, error: 'The desktop is already in use by another computer_use call.' } as unknown as JsonValue
      busy = true
      const signal = AbortSignal.any([exec.signal, AbortSignal.timeout(config.timeoutMs)])
      try {
        await desktop.openBrowser(args.url, signal)
        const result = await runComputerTask({
          task, desktop, transport, signal,
          model: config.model,
          reasoningEffort: config.reasoningEffort,
          maxTurns: config.maxTurns,
          maxOutputTokens: config.maxOutputTokens,
        })
        await mkdir(host.outputDir, { recursive: true })
        const screenshot = resolve(host.outputDir, `screen-${Date.now()}.png`)
        await writeFile(screenshot, result.screenshot)
        await host.record?.({
          task, url: args.url, status: result.status, turns: result.turns, actions: result.actions,
          report: result.summary, screenshot,
        }).catch(() => {})
        return {
          ok: result.status === 'completed',
          status: result.status,
          report: result.summary,
          turns: result.turns,
          actions: result.actions,
          screenshot,
        } as unknown as JsonValue
      } catch (error) {
        exec.signal.throwIfAborted()
        const timedOut = signal.aborted
        return {
          ok: false,
          error: timedOut ? `The task did not finish within ${config.timeoutMs} ms.` : error instanceof Error ? error.message : String(error),
        } as unknown as JsonValue
      } finally {
        busy = false
      }
    },
  })
}

/**
 * Standalone mount: registers the tool globally with a configured endpoint
 * and key. Hosts that provide their own credential mount
 * {@link computerUseTool} instead.
 */
export function apply(ctx: Context, config: Config): void {
  const home = process.env['DSH_HOME']?.trim() || join(process.env['HOME'] ?? '.', '.dsh')
  const tool = computerUseTool(config, { outputDir: join(home, 'super110', 'computer-use') })
  ctx.effect(() => ctx.tools.register(tool))
}
