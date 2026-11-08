import { describe, expect, it } from 'vitest'
import type { Report } from '../src/domain/model.ts'
import { deriveStage, isEnded, needsPerson, type StageFacts } from '../src/domain/stage.ts'

function facts(overrides: Partial<StageFacts> = {}): StageFacts {
  return {
    status: 'open',
    assignment: undefined,
    latestReport: undefined,
    pendingQuestions: 0,
    personSpokeAfterLatestReport: false,
    ...overrides,
  }
}

function report(kind: Report['kind'], questioned = false): Report {
  return { kind, text: `${kind} report`, at: 1_700_000_000_000, ...(questioned ? { questioned: true } : {}) }
}

describe('deriveStage', () => {
  it('has no stage once the ticket ended', () => {
    expect(deriveStage(facts({ status: 'ended' }))).toBeUndefined()
  })

  it('reports person/answer while a question is unanswered, whatever the last report said', () => {
    expect(
      deriveStage(facts({ pendingQuestions: 1, latestReport: report('ready'), assignment: { status: 'running' } })),
    ).toBe('person/answer')
  })

  it('reports person/review for a ready result', () => {
    expect(deriveStage(facts({ latestReport: report('ready'), assignment: { status: 'ended' } }))).toBe('person/review')
  })

  it('reports person/blocked and person/failed for blocking reports', () => {
    expect(deriveStage(facts({ latestReport: report('blocked'), assignment: { status: 'ended' } }))).toBe('person/blocked')
    expect(deriveStage(facts({ latestReport: report('failed'), assignment: { status: 'ended' } }))).toBe('person/failed')
  })

  it('releases a blocked or failed ticket back to work once a person speaks again', () => {
    const released = { assignment: { status: 'ended' as const }, personSpokeAfterLatestReport: true }
    expect(deriveStage(facts({ ...released, latestReport: report('blocked') }))).toBe('idle')
    expect(deriveStage(facts({ ...released, latestReport: report('failed') }))).toBe('idle')
  })

  it('queues a ticket with no executor or one waiting for a slot', () => {
    expect(deriveStage(facts())).toBe('working/queued')
    expect(deriveStage(facts({ assignment: { status: 'queued' } }))).toBe('working/queued')
  })

  it('naps when the turn is over with nothing outstanding', () => {
    expect(deriveStage(facts({ latestReport: report('progress'), assignment: { status: 'running' } }))).toBe('idle')
    expect(deriveStage(facts({ latestReport: report('dropped'), assignment: { status: 'ended' } }))).toBe('idle')
    expect(deriveStage(facts({ assignment: { status: 'ended' } }))).toBe('idle')
  })

  it('is busy otherwise', () => {
    expect(deriveStage(facts({ assignment: { status: 'running' } }))).toBe('working')
    // A suspended assignment keeps its slot bookkeeping but still reads as occupied,
    // not as queued: the worker was started and will be resumed, not launched.
    expect(deriveStage(facts({ assignment: { status: 'suspended' } }))).toBe('working')
  })

  it('never reports a stage whose branch is unreachable for an open ticket', () => {
    const stages = new Set(
      [
        facts(),
        facts({ assignment: { status: 'running' } }),
        facts({ assignment: { status: 'ended' } }),
        facts({ latestReport: report('ready') }),
        facts({ pendingQuestions: 2 }),
      ].map((f) => deriveStage(f)),
    )
    expect(stages.has(undefined)).toBe(false)
  })
})

describe('needsPerson', () => {
  it('treats every person/* stage as needing a person and nothing else', () => {
    expect(needsPerson('person/answer')).toBe(true)
    expect(needsPerson('person/review')).toBe(true)
    expect(needsPerson('person/blocked')).toBe(true)
    expect(needsPerson('person/failed')).toBe(true)
    expect(needsPerson('working')).toBe(false)
    expect(needsPerson('working/queued')).toBe(false)
    expect(needsPerson('idle')).toBe(false)
    expect(needsPerson(undefined)).toBe(false)
  })
})

describe('isEnded', () => {
  it('reads the stored status rather than any derived field', () => {
    expect(isEnded({ status: 'ended' })).toBe(true)
    expect(isEnded({ status: 'open' })).toBe(false)
  })
})
