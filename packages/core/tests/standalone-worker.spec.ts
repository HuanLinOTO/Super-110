import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { AgentSetup } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { StandaloneWorkerAgent } from '../src/agent/standalone-worker.ts'

it.each(['create', 'resume'] as const)('mounts the worker preset before the first turn after %s', async (operation) => {
  const cwd = await mkdtemp(join(tmpdir(), 'super110-worker-'))
  const calls: string[] = []
  const messages: ReturnType<typeof createAssistantMessage>[] = []
  const agent = {
    session: { deriveMessages: () => messages.slice() },
    followup() {
      calls.push('turn')
      messages.push(createAssistantMessage({
        content: [{ type: 'text', text: 'Report' }],
        source: { provider: 'test', model: 'test' },
      }))
    },
    whenIdle: async () => {},
  }
  const mount = vi.fn(async () => {
    await Promise.resolve()
    calls.push('mount')
  })
  const newAgent = async (method: typeof operation, { setup }: { setup: AgentSetup }) => {
    if (method !== operation) throw new Error('No session to resume')
    await setup(scope, agent as never)
    return { agent, dispose: async () => {} }
  }
  const scope = {
    tools: { register: () => {} },
    on: () => {},
  } as unknown as Context
  const ctx = {
    agentPresets: { mount },
    agents: {
      create: (options: { setup: AgentSetup }) => newAgent('create', options),
      resume: (options: { setup: AgentSetup }) => newAgent('resume', options),
    },
    permissionPresets: { set: () => {} },
  } as unknown as Context
  try {
    const worker = new StandaloneWorkerAgent(ctx, 'test-worker', cwd, { sourceKind: 'test', summary: 'Worker command' }, () => calls.push('setup tools'))
    const result = await worker.run('Do work', () => {}, new AbortController().signal)
    expect(mount).toHaveBeenCalledExactlyOnceWith(scope, 'super110-worker')
    expect(calls).toEqual(['mount', 'setup tools', 'turn'])
    expect(result).toEqual({ status: 'completed', body: 'Report' })
    await worker.dispose()
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
})
