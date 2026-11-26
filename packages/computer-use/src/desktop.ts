/**
 * The X11 desktop the computer-use model operates: xdotool for input, scrot
 * for screenshots, Chromium as the browser.
 *
 * @module @super110/computer-use/desktop
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { planAction, type Screen } from './actions.ts'

const run = promisify(execFile)
const COMMAND_TIMEOUT_MS = 15_000
const BROWSER_SETTLE_MS = 1500

/** What the task loop needs from a desktop. */
export interface Desktop {
  readonly screen: Screen
  /** A PNG of the whole screen. */
  screenshot(signal: AbortSignal): Promise<Buffer>
  /** Perform one model action. */
  perform(action: unknown, signal: AbortSignal): Promise<void>
  /** Make sure a browser window is open, optionally on `url`. */
  openBrowser(url: string | undefined, signal: AbortSignal): Promise<void>
}

export interface X11DesktopOptions {
  readonly display: string
  readonly screen: Screen
  /** Browser executable; it is started once and reused. */
  readonly browser: string
}

export class X11Desktop implements Desktop {
  readonly screen: Screen
  private browser: ChildProcess | undefined

  constructor(private readonly options: X11DesktopOptions) {
    this.screen = options.screen
  }

  private get env(): NodeJS.ProcessEnv {
    return { ...process.env, DISPLAY: this.options.display }
  }

  private async exec(command: string, args: readonly string[], signal: AbortSignal): Promise<void> {
    try {
      await run(command, args, { env: this.env, signal, timeout: COMMAND_TIMEOUT_MS })
    } catch (error) {
      signal.throwIfAborted()
      const detail = (error as { stderr?: string }).stderr?.trim()
      throw new Error(`${command} failed${detail ? ': ' + detail.slice(0, 300) : ''}`, { cause: error })
    }
  }

  async screenshot(signal: AbortSignal): Promise<Buffer> {
    const path = join(tmpdir(), `super110-screen-${randomUUID()}.png`)
    try {
      await this.exec('scrot', ['--overwrite', '--silent', path], signal)
      return await readFile(path)
    } finally {
      await rm(path, { force: true })
    }
  }

  async perform(action: unknown, signal: AbortSignal): Promise<void> {
    const plan = planAction(action, this.screen)
    const held: string[] = []
    try {
      for (const key of plan.hold) {
        await this.exec('xdotool', ['keydown', key], signal)
        held.push(key)
      }
      for (const step of plan.steps) {
        if ('pauseMs' in step) await delay(step.pauseMs, undefined, { signal })
        else await this.exec('xdotool', step.xdotool, signal)
      }
    } finally {
      // Released even when the action failed, so no modifier stays stuck.
      for (const key of held.reverse()) {
        await this.exec('xdotool', ['keyup', key], AbortSignal.timeout(COMMAND_TIMEOUT_MS)).catch(() => {})
      }
    }
  }

  async openBrowser(url: string | undefined, signal: AbortSignal): Promise<void> {
    const running = this.browser !== undefined && this.browser.exitCode === null && this.browser.signalCode === null
    if (running && url === undefined) return
    // A second invocation with the same profile opens the URL in the running
    // instance and exits.
    const child = spawn(this.options.browser, url === undefined ? [] : [url], {
      env: this.env,
      detached: true,
      stdio: 'ignore',
    })
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', (error) => reject(new Error('The browser could not be started', { cause: error })))
    })
    child.unref()
    if (!running) this.browser = child
    await delay(BROWSER_SETTLE_MS, undefined, { signal })
  }
}
