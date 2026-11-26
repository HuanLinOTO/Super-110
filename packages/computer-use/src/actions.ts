/**
 * Translation of OpenAI computer-tool actions into xdotool invocations.
 *
 * The model speaks in screen pixels and key names such as `CTRL` or `ENTER`;
 * xdotool speaks in X11 button numbers and keysyms. Everything here is pure so
 * the mapping can be checked without a display.
 *
 * @module @super110/computer-use/actions
 */

export interface Screen {
  readonly width: number
  readonly height: number
}

/** One planned operation: an xdotool argument list or a pause. */
export type Step = { readonly xdotool: readonly string[] } | { readonly pauseMs: number }

/** A validated action: modifiers held around its steps, released in reverse. */
export interface Plan {
  readonly hold: readonly string[]
  readonly steps: readonly Step[]
}

export class ComputerActionError extends Error {
  override readonly name = 'ComputerActionError'
}

const KEYSYMS: Readonly<Record<string, string>> = {
  ENTER: 'Return', RETURN: 'Return',
  ESC: 'Escape', ESCAPE: 'Escape',
  CTRL: 'ctrl', CONTROL: 'ctrl',
  SHIFT: 'shift',
  ALT: 'alt', OPTION: 'alt',
  META: 'super', CMD: 'super', COMMAND: 'super', SUPER: 'super', WIN: 'super',
  SPACE: 'space', TAB: 'Tab',
  BACKSPACE: 'BackSpace', DELETE: 'Delete', DEL: 'Delete', INSERT: 'Insert',
  HOME: 'Home', END: 'End', PAGEUP: 'Page_Up', PAGEDOWN: 'Page_Down',
  UP: 'Up', ARROWUP: 'Up', DOWN: 'Down', ARROWDOWN: 'Down',
  LEFT: 'Left', ARROWLEFT: 'Left', RIGHT: 'Right', ARROWRIGHT: 'Right',
  CAPSLOCK: 'Caps_Lock', PRINTSCREEN: 'Print',
}

const BUTTONS: Readonly<Record<string, string>> = { left: '1', wheel: '2', middle: '2', right: '3', back: '8', forward: '9' }

/** Scroll units per wheel click, matching OpenAI's reference Docker harness. */
const SCROLL_UNIT = 100
const MAX_SCROLL_CLICKS = 50
const TYPE_DELAY_MS = 12
const WAIT_MS = 2000

/**
 * Map one model key name to an xdotool keysym.
 *
 * @param name - a key name such as `CTRL`, `ArrowUp`, `a` or `F5`.
 * @returns the keysym xdotool understands.
 */
export function xdotoolKey(name: string): string {
  const trimmed = name.trim()
  if (trimmed === '' || /\s/u.test(trimmed)) throw new ComputerActionError('Invalid key name')
  const mapped = KEYSYMS[trimmed.toUpperCase().replace(/[_-]/gu, '')]
  if (mapped !== undefined) return mapped
  if (/^F([1-9]|1[0-9]|2[0-4])$/iu.test(trimmed)) return trimmed.toUpperCase()
  return [...trimmed].length === 1 ? trimmed.toLowerCase() : trimmed
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new ComputerActionError('Invalid computer action')
  return value as Record<string, unknown>
}

function coordinate(value: unknown, limit: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) throw new ComputerActionError('Invalid action coordinate')
  return String(Math.min(limit - 1, Math.max(0, Math.round(value))))
}

function point(value: unknown, screen: Screen): [string, string] {
  if (Array.isArray(value)) return [coordinate(value[0], screen.width), coordinate(value[1], screen.height)]
  const { x, y } = record(value)
  return [coordinate(x, screen.width), coordinate(y, screen.height)]
}

function keys(value: unknown, required: boolean): string[] {
  if (value === undefined || value === null) {
    if (required) throw new ComputerActionError('A keypress action requires keys')
    return []
  }
  if (!Array.isArray(value) || value.some((key) => typeof key !== 'string') || (required && value.length === 0)) {
    throw new ComputerActionError('Invalid action keys')
  }
  return (value as string[]).map(xdotoolKey)
}

function wheel(delta: unknown, negative: string, positive: string): Step[] {
  if (delta === undefined || delta === null || delta === 0) return []
  if (typeof delta !== 'number' || !Number.isFinite(delta)) throw new ComputerActionError('Invalid scroll amount')
  const clicks = Math.min(MAX_SCROLL_CLICKS, Math.max(1, Math.round(Math.abs(delta) / SCROLL_UNIT)))
  return [{ xdotool: ['click', '--repeat', String(clicks), delta < 0 ? negative : positive] }]
}

/**
 * Validate a model action and plan the xdotool calls that perform it.
 *
 * @param input - one entry of a `computer_call`'s `actions` array.
 * @param screen - the display size; coordinates are clamped to it.
 * @returns the modifiers to hold and the steps to run.
 */
export function planAction(input: unknown, screen: Screen): Plan {
  const action = record(input)
  const move = (): Step => ({ xdotool: ['mousemove', '--sync', ...point(action, screen)] })
  switch (action['type']) {
    case 'click': {
      const button = BUTTONS[typeof action['button'] === 'string' ? action['button'] : 'left']
      if (button === undefined) throw new ComputerActionError('Unsupported mouse button')
      return { hold: keys(action['keys'], false), steps: [move(), { xdotool: ['click', button] }] }
    }
    case 'double_click':
      return { hold: keys(action['keys'], false), steps: [move(), { xdotool: ['click', '--repeat', '2', '--delay', '80', '1'] }] }
    case 'move':
      return { hold: keys(action['keys'], false), steps: [move()] }
    case 'drag': {
      const path = action['path']
      if (!Array.isArray(path) || path.length < 2) throw new ComputerActionError('A drag action requires at least two points')
      const [first, ...rest] = path.map((entry) => point(entry, screen))
      return {
        hold: keys(action['keys'], false),
        steps: [
          { xdotool: ['mousemove', '--sync', ...first!] },
          { xdotool: ['mousedown', '1'] },
          ...rest.map((next): Step => ({ xdotool: ['mousemove', '--sync', ...next] })),
          { xdotool: ['mouseup', '1'] },
        ],
      }
    }
    case 'scroll':
      return {
        hold: keys(action['keys'], false),
        steps: [move(), ...wheel(action['scroll_y'], '4', '5'), ...wheel(action['scroll_x'], '6', '7')],
      }
    case 'keypress':
      return { hold: [], steps: [{ xdotool: ['key', '--clearmodifiers', keys(action['keys'], true).join('+')] }] }
    case 'type': {
      const text = action['text']
      if (typeof text !== 'string') throw new ComputerActionError('A type action requires text')
      return { hold: [], steps: text === '' ? [] : [{ xdotool: ['type', '--delay', String(TYPE_DELAY_MS), '--', text] }] }
    }
    case 'wait':
      return { hold: [], steps: [{ pauseMs: WAIT_MS }] }
    case 'screenshot':
      return { hold: [], steps: [] }
  }
  throw new ComputerActionError('Unsupported computer action')
}
