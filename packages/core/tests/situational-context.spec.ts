import { describe, expect, it } from 'vitest'
import type { Config } from '../src/index.ts'
import { Orchestrator } from '../src/service.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { ThreadRef } from '../src/domain/model.ts'

const thread: ThreadRef = {
  source: 'onebot',
  instance: 'default',
  channel: 'group',
  channelId: '747348481',
}

function config(): Config {
  return {
    stateDir: '',
    maxWorkers: 3,
    heartbeatTimeoutMs: 60_000,
    workerTurnTimeoutMs: 600_000,
    workerStallTimeoutMs: 180_000,
    backgroundJobLimitMs: 1_800_000,
    superTurnTimeoutMs: 900_000,
    watchdogIntervalMs: 5000,
    maxToolRounds: 20,
    workerWorkspace: '',
    leadUpCount: 8,
    md2imgMaxMarkdownChars: 8_000,
    maxOutputTokens: 32_768,
    llmProvider: 'newapi',
    llmModel: 'GLM5.2N',
    superReasoningEffort: 'off',
    workerReasoningEffort: 'high',
    permissionPreset: 'workspace-write',
    workerAgentPreset: 'super110-worker',
    owners: [],
    adminOnlyGroups: [],
    persona: '',
    listen: ['747348481'],
  }
}

function orchestrator(
  toolNames?: readonly string[],
): { service: Orchestrator; contexts: { name: string; text: () => string }[] } {
  const contexts: { name: string; text: () => string }[] = []
  const agent = { status: 'idle' as const, session: { header: { createdAt: 0 } }, followup: () => {}, cancel: () => {} }
  const ctx = {
    workspaceRegistry: {
      create: async (path: string) => ({ path, attachSession: async () => {}, detachSession: async () => {} }),
    },
    agents: {
      resume: async (o: { setup?: (c: Context) => void }) => {
        o.setup?.(ctx as unknown as Context)
        return { agent, dispose: async () => {} }
      },
      create: async (o: { setup?: (c: Context) => void }) => {
        o.setup?.(ctx as unknown as Context)
        return { agent, dispose: async () => {} }
      },
    },
    permissionPresets: { set: () => {} },
    sessionTitle: { rename: () => {} },
    systemPrompt: {
      getSectionOrder: () => 0,
      getContextOrder: () => 0,
      section: () => {},
      context: (value: { name: string; text: () => string }) => {
        contexts.push(value)
        return () => {}
      },
    },
    tools: {
      register: () => () => {},
      // Only present when a test names the global layer: a fake without it takes
      // the same "cannot list tools" path a thin deployment does.
      ...(toolNames === undefined
        ? {}
        : {
            definitions: () => toolNames.map((name) => ({ name })),
            restrict: () => () => {},
          }),
    },
    subagents: {},
  } as unknown as Context

  return { service: new Orchestrator({ ctx, config: config(), stateDir: '/tmp/super110' }), contexts }
}

/** The situation half of the two registered contexts; the other one is identity. */
function situation(contexts: { name: string; text: () => string }[]): string {
  return contexts.find((entry) => entry.name === 'super110:situation')?.text() ?? ''
}

describe('situational context', () => {
  it('is empty while nothing is running, so an idle prompt stays small', async () => {
    const { service, contexts } = orchestrator()
    await service.start()
    // Identity, channel and situation. The first two say nothing useful yet;
    // the channel block still names the default shape, which is how the model
    // knows a chat is not a review thread.
    expect(contexts.map((entry) => entry.name)).toEqual(['super110:self', 'super110:channel', 'super110:situation'])
    expect(situation(contexts)).toBe('')
    // No source connected, so the bot has no account to name — and inventing
    // one would be worse than saying nothing.
    expect(contexts[0]?.text()).toBe('')
  })

  // The failure this closes: Super reasoned from its own toolset, decided the
  // deployment had no image tool, and wrote that into a task — sending the
  // worker off to draw with System.Drawing while generate_image sat right there
  // in the layer it was denied.
  it('tells Super what its workers have and it does not', async () => {
    const { service, contexts } = orchestrator(['bash', 'md2img', 'generate_image'])
    await service.start()
    const text = situation(contexts)
    expect(text).toContain('【你的下属】')
    expect(text).toContain('generate_image')
    // The presenter is on the whitelist: it is how Super speaks, not work it hands out.
    expect(text).not.toContain('md2img')
  })

  it('lists what is running, with stage and the latest word from the worker', async () => {
    const { service, contexts } = orchestrator()
    await service.start()
    const dispatched = await service['dispatcher'].dispatch({
      goal: '找到移动端白屏的根因',
      threads: [{ key: 'onebot/default/group:747348481', thread }],
      originTriggerId: 'super110/tool',
    })
    service['board'].report(dispatched.ticket.id, { kind: 'progress', text: '已经看到控制台报错', at: Date.now() })

    const text = situation(contexts)
    expect(text).toContain('【正在进行的活】')
    expect(text).toContain(dispatched.ticket.id)
    expect(text).toContain('找到移动端白屏的根因')
    expect(text).toContain('已经看到控制台报错')
    // The instruction that keeps Super from doing the work itself.
    expect(text).toContain('super110_reply')
  })

  // Reply and cancel can only end a ticket; naming the other two is what makes
  // "it is still working" something Super can do instead of guess.
  it('names the two tools that reach a running worker', async () => {
    const { service } = orchestrator()
    await service.start()
    await service['dispatcher'].dispatch({
      goal: '找到移动端白屏的根因',
      threads: [{ key: 'onebot/default/group:747348481', thread }],
      originTriggerId: 'super110/tool',
    })
    const text = service.situationalContext()
    expect(text).toContain('super110_tell')
    expect(text).toContain('super110_peek')
  })

  it('is re-evaluated per request rather than frozen at session open', async () => {
    const { service, contexts } = orchestrator()
    await service.start()
    const read = contexts.find((entry) => entry.name === 'super110:situation')?.text
    expect(read?.()).toBe('')
    await service['dispatcher'].dispatch({
      goal: '第二件事',
      threads: [{ key: 'onebot/default/group:747348481', thread }],
      originTriggerId: 'super110/tool',
    })
    // Same registered callback, different answer.
    expect(read?.()).toContain('第二件事')
  })

  it('caps the list and says how many it hid', async () => {
    const { service, contexts } = orchestrator()
    await service.start()
    for (let i = 0; i < 10; i++) {
      await service['dispatcher'].dispatch({
        goal: '任务 ' + i,
        threads: [{ key: 'onebot/default/group:747348481', thread }],
        originTriggerId: 'super110/tool',
      })
    }
    expect(situation(contexts)).toMatch(/还有 [0-9]+ 件未列出/)
  })
})
