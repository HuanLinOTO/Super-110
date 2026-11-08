import { describe, expect, it } from 'vitest'
import { WorkerPool } from '../src/dispatch/pool.ts'

function request(id: string, priority: 'urgent' | 'normal' | 'low' = 'normal', fromPerson = false) {
  return { id, priority, fromPerson }
}

describe('WorkerPool capacity', () => {
  it('grants normal slots up to the configured count', () => {
    const pool = new WorkerPool(2)
    expect(pool.acquire(request('a')).ok).toBe(true)
    expect(pool.acquire(request('b')).ok).toBe(true)
    expect(pool.active).toEqual(['a', 'b'])
  })

  it('refuses a fourth normal request once normal capacity is full', () => {
    const pool = new WorkerPool(2)
    pool.acquire(request('a'))
    pool.acquire(request('b'))
    const grant = pool.acquire(request('c'))
    expect(grant).toEqual({ ok: false, reason: 'no-slot' })
    expect(pool.waiting).toEqual(['c'])
  })

  it('lets a person use the reserved slot that new work may not take', () => {
    const pool = new WorkerPool(1)
    pool.acquire(request('background'))
    // A bot's own initiative waits.
    expect(pool.acquire(request('initiative', 'normal', false)).ok).toBe(false)
    // A person does not.
    expect(pool.acquire(request('person', 'normal', true))).toEqual({ ok: true, slot: 'reserved' })
  })

  it('refuses a second person once the reserved slot is spent', () => {
    const pool = new WorkerPool(1)
    pool.acquire(request('a'))
    pool.acquire(request('person1', 'normal', true))
    expect(pool.acquire(request('person2', 'normal', true)).ok).toBe(false)
  })

  it('can be configured without the reserved slot', () => {
    const pool = new WorkerPool(1, false)
    pool.acquire(request('a'))
    expect(pool.acquire(request('person', 'normal', true)).ok).toBe(false)
  })

  it('rejects a nonsensical size instead of behaving oddly later', () => {
    expect(() => new WorkerPool(0)).toThrow(/at least 1/)
  })
})

describe('WorkerPool ordering', () => {
  it('serves waiting tickets by priority, then by arrival', () => {
    const pool = new WorkerPool(1)
    pool.acquire(request('running'))
    pool.acquire(request('normal-1', 'normal'))
    pool.acquire(request('urgent-1', 'urgent'))
    pool.acquire(request('normal-2', 'normal'))
    pool.acquire(request('low-1', 'low'))
    expect(pool.waiting).toEqual(['urgent-1', 'normal-1', 'normal-2', 'low-1'])
  })

  it('admits the head of the queue when a slot frees', () => {
    const pool = new WorkerPool(1)
    pool.acquire(request('running'))
    pool.acquire(request('later', 'normal'))
    pool.acquire(request('sooner', 'urgent'))
    const admitted = pool.release('running')
    expect(admitted?.id).toBe('sooner')
    expect(pool.active).toEqual(['sooner'])
  })

  it('returns nothing when the queue is empty', () => {
    const pool = new WorkerPool(1)
    pool.acquire(request('only'))
    expect(pool.release('only')).toBeUndefined()
  })

  it('forgets a queued ticket without granting it a slot', () => {
    const pool = new WorkerPool(1)
    pool.acquire(request('running'))
    pool.acquire(request('queued'))
    pool.forget('queued')
    expect(pool.waiting).toEqual([])
    expect(pool.release('running')).toBeUndefined()
  })
})

describe('WorkerPool preemption', () => {
  it('names a low holder an urgent ticket may preempt', () => {
    const pool = new WorkerPool(1)
    pool.acquire(request('low-work', 'low'))
    const grant = pool.acquire(request('urgent-work', 'urgent'))
    expect(grant).toEqual({ ok: false, reason: 'no-slot', preemptable: 'low-work' })
  })

  it('does not promise a preemption it cannot deliver', () => {
    const pool = new WorkerPool(1)
    pool.acquire(request('normal-work', 'normal'))
    const grant = pool.acquire(request('urgent-work', 'urgent'))
    expect(grant).toEqual({ ok: false, reason: 'no-slot' })
  })

  it('never preempts the reserved person slot', () => {
    const pool = new WorkerPool(1)
    pool.acquire(request('normal-work', 'normal'))
    pool.acquire(request('person', 'low', true))
    // Both slots are used, and the low holder is a person: nothing to preempt.
    const grant = pool.acquire(request('urgent', 'urgent'))
    expect(grant).toEqual({ ok: false, reason: 'no-slot', preemptable: 'person' })
  })

  it('lets a suspended ticket re-acquire without queueing again', () => {
    const pool = new WorkerPool(1)
    pool.acquire(request('a'))
    pool.release('a')
    expect(pool.holds('a')).toBe(false)
    expect(pool.acquire(request('a'))).toEqual({ ok: true, slot: 'normal' })
  })
})
