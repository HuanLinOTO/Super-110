import { describe, expect, it } from 'vitest'
import { clockOf, worthOpening } from '../src/client/card-parts.tsx'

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
