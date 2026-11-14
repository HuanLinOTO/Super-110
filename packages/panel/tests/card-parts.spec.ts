import { describe, expect, it } from 'vitest'
import { argsOf, clockOf, resultOf, worthOpening } from '../src/client/card-parts.tsx'

describe('clockOf', () => {
  it('pads to a four-digit clock the shell is read in', () => {
    // Local time: the ledger, the transcript and the reader's wristwatch agree.
    const at = new Date(2026, 10, 14, 9, 5).getTime()
    expect(clockOf(at)).toBe('09:05')
  })
})

describe('worthOpening', () => {
  it('leaves a short single-line body in place', () => {
    expect(worthOpening('在')).toBe(false)
  })

  it('opens a body the card would clamp', () => {
    expect(worthOpening('x'.repeat(200))).toBe(true)
  })

  it('opens a body with its own line breaks, however short', () => {
    // Four lines of two words each are still four lines the row cannot show.
    expect(worthOpening('一\n二')).toBe(true)
  })
})

describe('argsOf', () => {
  it('reads a call that is still running', () => {
    expect(argsOf({ argsRaw: '{"goal":"查一下"}' })).toEqual({ goal: '查一下' })
  })

  it('reads a settled call, whose head was backfilled into call', () => {
    // The bug this guards: a finished call keeps nothing on itself, so reading
    // only the top level made every settled card claim it had no arguments.
    expect(argsOf({ call: { name: 'super110_reply', argsRaw: '{"text":"在"}' } })).toEqual({ text: '在' })
  })

  it('answers an empty object while the arguments are still streaming', () => {
    // Half a JSON document is not a JSON document; the card shows its skeleton.
    expect(argsOf({ argsRaw: '{"goal":"查一' })).toEqual({})
  })

  it('answers an empty object when the window cut the call away', () => {
    expect(argsOf({})).toEqual({})
  })
})

describe('resultOf', () => {
  it('parses the answer the tool returned', () => {
    expect(resultOf({ content: [{ type: 'text', text: '{"ok":true,"ticket_id":"tk-6"}' }] })).toEqual({ ok: true, ticket_id: 'tk-6' })
  })

  it('keeps a plain-text answer readable instead of throwing', () => {
    expect(resultOf({ content: [{ type: 'text', text: 'done' }] })).toEqual({ message: 'done' })
  })

  it('answers an empty object for a call with no result yet', () => {
    expect(resultOf({})).toEqual({})
  })
})
