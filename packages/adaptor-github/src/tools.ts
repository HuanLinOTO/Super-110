/**
 * `github` — the gh command line, as one tool.
 *
 * There is no point re-implementing gh: it is already installed, already
 * maintained, and already knows every endpoint, every flag and every GraphQL
 * query. A hand-written wrapper would be a worse copy of it, kept in sync by
 * hand. So this runs the binary and hands back what it said.
 *
 * Why a tool at all, if the worker has bash: the router (Super) has no work
 * tools by design — it answers and dispatches. Without this, "帮我看一下那个 PR"
 * means waking a worker to run one command and wait for its report. GitHub is
 * also the one platform whose conversations *are* the work items, so looking at
 * one is part of answering, not a delegation.
 *
 * Registered globally like every adapter tool: workers inherit it with no
 * configuration, and the router sees it only because `SUPERVISOR_ALLOW` names
 * it.
 *
 * @module @super110/adaptor-github/tools
 */

import { execFile } from 'node:child_process'
import { defineTool } from '@deepseek-ai/dsh-tools'

/** How one gh invocation ended. */
export interface GitHubCommandResult {
  /** Process exit status; 1 when the binary could not be started at all. */
  readonly code: number
  readonly stdout: string
  readonly stderr: string
  /** Set when the command was killed rather than finished. */
  readonly timedOut?: boolean
  /** Set when no gh binary was found. */
  readonly missing?: boolean
}

export interface GitHubToolOptions {
  /** The token gh should authenticate with; undefined leaves gh's own credential alone. */
  readonly token: (sessionId: string) => string | undefined
  readonly requireToken?: boolean
  /** The directory to run in, so `--repo` can be left off inside a checkout. */
  readonly cwd?: () => string | undefined
  /** Injected so a test never needs a real gh binary. */
  readonly run?: (args: readonly string[], env: NodeJS.ProcessEnv, cwd: string | undefined) => Promise<GitHubCommandResult>
}

/** How long one command may take when the caller does not say. */
const DEFAULT_TIMEOUT_MS = 30_000
/** The ceiling, because a tool call holds a turn open. */
const MAX_TIMEOUT_MS = 120_000
/**
 * How much output one call may return.
 *
 * `gh pr diff` on a large pull request is megabytes. The model cannot use that,
 * and a truncated answer that says it was truncated is still an answer.
 */
const MAX_OUTPUT_CHARS = 40_000

export function githubTool(options: GitHubToolOptions) {
  const run = options.run ?? runGh
  return defineTool({
    name: 'github',
    description:
      '在 GitHub 上干活：查 issue / PR、看 CI 状态、读 diff、发评论、建 PR、改标签……参数就是 gh 命令后面那串词，子命令和 flag 全部原样支持。返回 stdout 和退出码。',
    parameters: {
      args: {
        type: 'array',
        items: { type: 'string' },
        required: true,
        description:
          '例如 ["pr","list","--repo","owner/repo","--json","number,title"]，或 ["issue","view","12","--comments"]。不要带开头的 gh 本身。',
      },
      repo_dir: {
        type: 'string',
        description: '可选。在哪个本地仓库目录里跑；给了就能省掉 --repo。',
      },
      timeout_ms: {
        type: 'number',
        description: '可选。最多等多久，默认 30000，上限 120000。',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const argv = (args.args ?? []).map((part) => String(part))
      if (argv.length === 0) {
        return { ok: false, reason: 'empty', message: 'args 是空的。要跑什么命令？比如 ["pr","list"]。' }
      }
      const asked = Number(args.timeout_ms ?? DEFAULT_TIMEOUT_MS)
      const timeoutMs = Number.isFinite(asked) ? Math.min(Math.max(Math.trunc(asked), 1000), MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS
      const cwd = String(args.repo_dir ?? '').trim() === '' ? options.cwd?.() : String(args.repo_dir).trim()
      const token = options.token(String(exec?.agent?.id ?? ''))
      if (options.requireToken && token === undefined) {
        return { ok: false, reason: 'no-source', message: '当前票据没有可用的 GitHub 连接。' }
      }
      const result = await run(argv, envFor(token, timeoutMs), cwd)
      if (result.missing === true) {
        return { ok: false, reason: 'no-gh', message: '找不到 gh 命令。装上 GitHub CLI（gh），再 gh auth login 一次。' }
      }
      if (result.timedOut === true) {
        return { ok: false, reason: 'timeout', message: `gh ${argv.join(' ')} 超过 ${timeoutMs}ms 还没结束。` }
      }
      const out = truncate(result.stdout)
      const err = truncate(result.stderr)
      return {
        ok: result.code === 0,
        code: result.code,
        stdout: out.text,
        ...(err.text === '' ? {} : { stderr: err.text }),
        ...(out.cut || err.cut ? { truncated: true } : {}),
      }
    },
  })
}

/**
 * The environment one gh call runs under.
 *
 * Every variable here exists to keep a tool call from hanging: gh asks questions
 * on a terminal by default, and there is no terminal on the other end. A prompt
 * that cannot be answered has to fail loudly instead of waiting for a turn that
 * is already over.
 */
function envFor(token: string | undefined, timeoutMs: number): NodeJS.ProcessEnv {
  return {
    ...process.env,
    // A failed prompt is a fast failure; a waiting prompt is a dead turn.
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GH_PAGER: 'cat',
    PAGER: 'cat',
    NO_COLOR: '1',
    // Only set when the deployment configured one: gh's own stored credential
    // is what an unconfigured deployment runs on.
    ...(token === undefined ? {} : { GH_TOKEN: token }),
    ...(process.env.GH_TIMEOUT === undefined ? { GH_TIMEOUT: String(Math.ceil(timeoutMs / 1000)) } : {}),
  }
}

/**
 * Run the real binary.
 *
 * Nothing is piped through a shell: the arguments arrive as an array, so a
 * comment body containing `; rm -rf` is one argument and not a second command.
 */
function runGh(args: readonly string[], env: NodeJS.ProcessEnv, cwd: string | undefined): Promise<GitHubCommandResult> {
  return new Promise<GitHubCommandResult>((resolve) => {
    execFile(
      'gh',
      [...args],
      {
        env,
        ...(cwd === undefined || cwd === '' ? {} : { cwd }),
        timeout: MAX_TIMEOUT_MS,
        maxBuffer: 32 * 1024 * 1024,
        windowsHide: true,
      },
      (error, stdout, stderr) => {
        const raw = error as (Error & { code?: unknown; killed?: boolean }) | null
        if (raw === null) {
          resolve({ code: 0, stdout, stderr })
          return
        }
        if (raw.code === 'ENOENT') {
          resolve({ code: 1, stdout: '', stderr: 'gh is not installed', missing: true })
          return
        }
        const code = typeof raw.code === 'number' ? raw.code : 1
        resolve({ code, stdout, stderr, ...(raw.killed === true ? { timedOut: true } : {}) })
      },
    )
  })
}

/**
 * The credential gh already holds, when it holds one.
 *
 * A machine with the GitHub CLI set up already has a token in its keyring.
 * Asking for a second copy of the same secret in a config form is asking the
 * operator to keep two things in sync that are the same thing.
 *
 * @returns the token, or undefined when gh is missing or not logged in.
 */
export function ghStoredToken(): Promise<string | undefined> {
  return new Promise<string | undefined>((resolve) => {
    execFile(
      'gh',
      ['auth', 'token'],
      { env: { ...process.env, GH_PROMPT_DISABLED: '1' }, timeout: 10_000, windowsHide: true },
      (error, stdout) => {
        if (error !== null) {
          resolve(undefined)
          return
        }
        const token = stdout.trim()
        resolve(token === '' ? undefined : token)
      },
    )
  })
}

/** Cut one stream down to something a context can hold, and say that it was cut. */
function truncate(text: string): { text: string; cut: boolean } {
  if (text.length <= MAX_OUTPUT_CHARS) return { text, cut: false }
  return { text: text.slice(0, MAX_OUTPUT_CHARS) + '\n…（后面还有 ' + String(text.length - MAX_OUTPUT_CHARS) + ' 个字符被截掉了）', cut: true }
}
