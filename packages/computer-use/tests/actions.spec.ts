import { describe, expect, it } from 'vitest'
import { ComputerActionError, planAction, xdotoolKey } from '../src/actions.ts'

const screen = { width: 1600, height: 900 }

describe('xdotoolKey', () => {
  it('maps model key names to X11 keysyms', () => {
    expect(['ENTER', 'ctrl', 'Option', 'CMD', 'ArrowUp', 'PAGE_DOWN', 'Esc', 'A', 'f5', 'Tab'].map(xdotoolKey))
      .toEqual(['Return', 'ctrl', 'alt', 'super', 'Up', 'Page_Down', 'Escape', 'a', 'F5', 'Tab'])
  })

  it('passes unknown keysyms through and rejects blanks', () => {
    expect(xdotoolKey('KP_Enter')).toBe('KP_Enter')
    expect(() => xdotoolKey(' ')).toThrow(ComputerActionError)
    expect(() => xdotoolKey('ctrl c')).toThrow(ComputerActionError)
  })
})

describe('planAction', () => {
  it('moves before clicking and holds modifiers around the click', () => {
    expect(planAction({ type: 'click', button: 'right', x: 10.4, y: 20.6, keys: ['SHIFT'] }, screen)).toEqual({
      hold: ['shift'],
      steps: [{ xdotool: ['mousemove', '--sync', '10', '21'] }, { xdotool: ['click', '3'] }],
    })
  })

  it('clamps coordinates to the screen', () => {
    expect(planAction({ type: 'move', x: -5, y: 5000 }, screen).steps).toEqual([{ xdotool: ['mousemove', '--sync', '0', '899'] }])
  })

  it('drags along every point of the path', () => {
    expect(planAction({ type: 'drag', path: [{ x: 1, y: 2 }, [3, 4], { x: 5, y: 6 }] }, screen).steps).toEqual([
      { xdotool: ['mousemove', '--sync', '1', '2'] },
      { xdotool: ['mousedown', '1'] },
      { xdotool: ['mousemove', '--sync', '3', '4'] },
      { xdotool: ['mousemove', '--sync', '5', '6'] },
      { xdotool: ['mouseup', '1'] },
    ])
    expect(() => planAction({ type: 'drag', path: [[1, 2]] }, screen)).toThrow(ComputerActionError)
  })

  it('turns scroll deltas into wheel clicks in both axes', () => {
    expect(planAction({ type: 'scroll', x: 800, y: 450, scroll_x: -40, scroll_y: 350 }, screen).steps).toEqual([
      { xdotool: ['mousemove', '--sync', '800', '450'] },
      { xdotool: ['click', '--repeat', '4', '5'] },
      { xdotool: ['click', '--repeat', '1', '6'] },
    ])
  })

  it('sends key combinations as one chord and text verbatim', () => {
    expect(planAction({ type: 'keypress', keys: ['CTRL', 'L'] }, screen).steps).toEqual([{ xdotool: ['key', '--clearmodifiers', 'ctrl+l'] }])
    expect(planAction({ type: 'type', text: '-rf "quoted"' }, screen).steps).toEqual([{ xdotool: ['type', '--delay', '12', '--', '-rf "quoted"'] }])
    expect(() => planAction({ type: 'keypress', keys: [] }, screen)).toThrow(ComputerActionError)
  })

  it('waits, ignores screenshot requests and rejects unknown actions', () => {
    expect(planAction({ type: 'wait' }, screen).steps).toEqual([{ pauseMs: 2000 }])
    expect(planAction({ type: 'screenshot' }, screen).steps).toEqual([])
    expect(() => planAction({ type: 'click', x: 'a', y: 1 }, screen)).toThrow(ComputerActionError)
    expect(() => planAction({ type: 'click', x: 1, y: 1, button: 'thumb' }, screen)).toThrow(ComputerActionError)
    expect(() => planAction({ type: 'launch' }, screen)).toThrow(ComputerActionError)
    expect(() => planAction(null, screen)).toThrow(ComputerActionError)
  })
})
