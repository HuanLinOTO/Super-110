/**
 * The X11 desktop the computer-use model operates: xdotool for input, the
 * Xvfb framebuffer for screenshots, Chromium as the browser.
 *
 * Xvfb started with `-fbdir` keeps its screen memory-mapped in a file in XWD
 * format. Reading that file and encoding it as PNG here avoids a screenshot
 * tool and the image-library dependency chain it would pull into the image.
 *
 * @module @super110/computer-use/desktop
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { crc32, deflate } from 'node:zlib'
import { planAction, type Screen } from './actions.ts'

const run = promisify(execFile)
const compress = promisify(deflate)
const COMMAND_TIMEOUT_MS = 15_000
const BROWSER_SETTLE_MS = 1500

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const XWD_HEADER_BYTES = 100
const XWD_COLOR_BYTES = 12

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8)
  head.writeUInt32BE(data.length, 0)
  head.write(type, 4, 'latin1')
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(data, crc32(head.subarray(4))), 0)
  return Buffer.concat([head, data, crc])
}

function maskShift(mask: number): number {
  let shift = 0
  while (shift < 32 && ((mask >>> shift) & 1) === 0) shift++
  return shift
}

/**
 * Encode a 24- or 32-bit TrueColor ZPixmap XWD image (what Xvfb's `-fbdir`
 * writes) as an RGB PNG.
 *
 * @param xwd - the XWD file contents.
 * @returns the PNG bytes.
 */
export async function xwdToPng(xwd: Buffer): Promise<Buffer> {
  if (xwd.length < XWD_HEADER_BYTES) throw new Error('The framebuffer is not a valid XWD image')
  const field = (index: number) => xwd.readUInt32BE(index * 4)
  const headerSize = field(0)
  const width = field(4)
  const height = field(5)
  const littleEndian = field(7) === 0
  const bitsPerPixel = field(11)
  const bytesPerLine = field(12)
  const masks = [field(14), field(15), field(16)]
  const offset = headerSize + field(19) * XWD_COLOR_BYTES
  if (field(1) !== 7 || field(2) !== 2 || bitsPerPixel !== 32 || width === 0 || height === 0 ||
      masks.some((mask) => mask === 0) || offset + bytesPerLine * height > xwd.length) {
    throw new Error('The framebuffer is not a 32-bit TrueColor XWD image')
  }
  const shifts = masks.map(maskShift)
  const rowBytes = 1 + width * 3
  const raw = Buffer.alloc(rowBytes * height)
  for (let y = 0; y < height; y++) {
    const source = offset + y * bytesPerLine
    let target = y * rowBytes + 1
    for (let x = 0; x < width; x++) {
      const pixel = littleEndian ? xwd.readUInt32LE(source + x * 4) : xwd.readUInt32BE(source + x * 4)
      raw[target++] = (pixel & masks[0]!) >>> shifts[0]!
      raw[target++] = (pixel & masks[1]!) >>> shifts[1]!
      raw[target++] = (pixel & masks[2]!) >>> shifts[2]!
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width, 0)
  header.writeUInt32BE(height, 4)
  header[8] = 8 // bit depth
  header[9] = 2 // truecolour
  return Buffer.concat([
    PNG_SIGNATURE,
    pngChunk('IHDR', header),
    pngChunk('IDAT', await compress(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
}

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
  /** The XWD file Xvfb maps its screen to (`-fbdir`). */
  readonly framebuffer: string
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
    let xwd: Buffer
    try {
      xwd = await readFile(this.options.framebuffer, { signal })
    } catch (error) {
      signal.throwIfAborted()
      throw new Error('The desktop is not running', { cause: error })
    }
    return xwdToPng(xwd)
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
