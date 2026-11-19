import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { WORK_RULES, WORK_RULES_ORDER, WORK_RULES_SECTION, apply } from '../src/index.ts'

/** One registered section, as the prompt registry would hold it. */
interface Section {
  name: string
  order: number
  text: string
}

/**
 * A context with the two seams `apply` touches, recording teardowns instead of
 * running them, because the withdrawal is what the test drives.
 */
function harness() {
  const sections: Section[] = []
  const teardowns: (() => unknown)[] = []
  const ctx = {
    systemPrompt: {
      section(options: Section) {
        sections.push(options)
        return () => {
          sections.splice(sections.indexOf(options), 1)
        }
      },
    },
    effect: (body: () => unknown) => {
      teardowns.push(body())
    },
  } as unknown as Context
  return { ctx, sections, teardowns }
}

describe('worker prompt', () => {
  it('registers one section at the policy position', () => {
    const h = harness()
    apply(h.ctx)
    expect(h.sections).toEqual([{ name: WORK_RULES_SECTION, order: WORK_RULES_ORDER, text: WORK_RULES }])
    // Between the last numbered policy and the first tool manual.
    expect(WORK_RULES_ORDER).toBeGreaterThan(800)
    expect(WORK_RULES_ORDER).toBeLessThan(1000)
  })

  it('withdraws the section when the preset unloads', () => {
    const h = harness()
    apply(h.ctx)
    expect(h.teardowns).toHaveLength(1)
    h.teardowns[0]?.()
    expect(h.sections).toEqual([])
  })

  it('says what the worker must not do, not how to do more', () => {
    expect(WORK_RULES).toContain('YAGNI')
    expect(WORK_RULES).toContain('只做被要求的那一件')
    expect(WORK_RULES).toContain('不跑全量测试')
    expect(WORK_RULES).toContain('报告极简')
    // Prose is what turns a two-line answer into a page: headings, bold,
    // connectives, a preamble and a summary are the four ways a report grows
    // without saying more.
    expect(WORK_RULES).toContain('不要 Markdown、修饰词、关联词、导语、总结')
  })

  // These two used to be appended to every task message instead. They are the
  // same for every dispatch, and a fresh activation has no prompt cache to
  // reuse, so per-ticket copies paid the prefill again on every dispatch.
  it('carries the delivery contract, so no task message has to', () => {
    expect(WORK_RULES).toContain('不要反问')
    expect(WORK_RULES).toContain('要人拍板就说清要他决定什么')
    // The one tool a worker may reach its superior with. Without it the rule
    // above is advice a worker cannot follow: it has no mouth to ask with.
    expect(WORK_RULES).toContain('super110_report')
    expect(WORK_RULES).toContain('读者是另一个 AI 代理')
  })

  it('names the shared workspace, because a worker opens in a place that is not the repository', () => {
    // Without this the worker finds an empty directory and no clue that it is
    // supposed to put something there: the first tickets did exactly nothing and
    // reported success.
    expect(WORK_RULES).toContain('共用的工作区')
    expect(WORK_RULES).toContain('clone')
  })

  it('stays short enough not to become the thing it forbids', () => {
    // A discipline that grew into a policy document makes its own point moot,
    // so the length is a real assertion and not a style note.
    expect([...WORK_RULES].length).toBeLessThan(560)
  })
})
