import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { AgentRegistry, type Agent } from '@deepseek-ai/dsh-agent'
import { AgentLoop } from '@deepseek-ai/dsh-agent-loop'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage, LlmAdapter, LlmRuntime, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SessionStore, type SessionId } from '@deepseek-ai/dsh-session'
import { SessionProjectionRegistry } from '@deepseek-ai/dsh-session-projection'
import { renderContextSnapshot, SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolsService, type ToolRegistry, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import { installMemory, installOwnedWorkerMemory, type MemoryFile, type MemoryOperation } from '../src/memory.ts'
import { NearBotBridge, NearBotSource } from '../src/source.ts'

function passthroughToolRoot(): ToolRegistry {
  let source: Pick<ToolRegistry, 'get' | 'getAll'> | undefined
  return {
    register() { throw new Error('register directly on ctx.tools in these tests') },
    include(registry) {
      source = registry
      return () => { if (source === registry) source = undefined }
    },
    get: (name, scope) => source?.get(name, scope),
    getAll: (scope) => source?.getAll(scope) ?? [],
  }
}

it('includes the current memory index in the actual Bot and Worker model requests', async () => {
  const initial = 'Use {{literal}} notation in release notes.'
  const updated = 'Write release notes in present tense.'
  let body = initial
  const requests: GenerateOptions[] = []
  const ctx = new Context()
  const runtime = [
    ctx.plugin(SessionStore),
    ctx.plugin(SessionProjectionRegistry),
    ctx.plugin(AgentRegistry),
    ctx.plugin(LlmRuntime),
    ctx.plugin(SystemPrompt, {}),
    ctx.plugin(ToolsService),
    ctx.plugin(AgentLoop, { agents: [] }),
  ]
  const driver = ctx.plugin({
    inject: ['agentLoop', 'agents', 'llm', 'tools'],
    apply(scope: Context) {
      scope.tools.setRoot(passthroughToolRoot())
      scope.llm.registerAdapter(['test'], new class extends LlmAdapter {
        async *stream(request: GenerateOptions): AsyncIterable<StreamChunk> {
          requests.push(request)
          yield { type: 'finish', reason: { kind: 'stop' } }
        }
      }())
    },
  })
  try {
    for (const fiber of runtime) await fiber.await()
    await driver.await()
    const parents = new Map<string, Agent>()
    driver.ctx.provide('subagents', {
      rootOf(agent: Agent): Agent {
        let current = agent
        for (;;) {
          const parent = parents.get(current.id)
          if (parent === undefined) return current
          current = parent
        }
      },
    })
    const create = (id: string, memory: boolean, parentAgent?: Agent) => {
      const created = driver.ctx.agents.create({
        sessionId: brandString<SessionId>(id),
        meta: {
          cwd: process.cwd(),
          ...(parentAgent === undefined ? {} : { parentSession: parentAgent.session.id }),
        },
        agentOptions: { provider: 'test', model: 'test' },
        ...(memory ? { setup: (scope: Context) => {
          installMemory(scope, () => async () => ({ name: 'MEMORY.md', revision: 1, body }))
        } } : {}),
      })
      void created.then(({ agent }) => {
        if (parentAgent !== undefined) parents.set(agent.id, parentAgent)
      })
      return created
    }
    const bot = await create('bot', true)
    const worker = await create('worker', true)
    const unrelated = await create('unrelated', false)
    const removeLocalMemory = installOwnedWorkerMemory(driver.ctx, () => bot.agent, () => async () => ({
      name: 'MEMORY.md', body, revision: 1,
    }))
    const localWorker = await create('local-worker', false, bot.agent)
    const unrelatedWorker = await create('unrelated-worker', false, unrelated.agent)
    for (const [child, parent] of [[localWorker, bot], [unrelatedWorker, unrelated]] as const) {
      ctx.emit('subagent/start', {
        runId: brandString(`${child.agent.id}-run`),
        provider: 'test',
        parentSessionId: parent.agent.session.id,
        id: child.agent.session.id,
        local: true,
      })
    }
    expect(ctx.tools.get('super110_nearbot_memory', localWorker.agent)).toBeDefined()
    expect(ctx.tools.get('super110_nearbot_memory', unrelatedWorker.agent)).toBeUndefined()
    const turn = async ({ agent }: typeof bot) => {
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: 'Work on the release notes.' }],
        source: { kind: 'super110', form: 'notice', sourceKind: 'nearbot', summary: 'Test' },
      }))
      await agent.whenIdle()
    }
    await turn(bot)
    body = updated
    await turn(worker)
    await turn(unrelated)
    await turn(localWorker)
    await turn(unrelatedWorker)
    expect(requests).toHaveLength(5)
    expect(JSON.stringify(requests[0]?.messages)).toContain(initial)
    expect(JSON.stringify(requests[1]?.messages)).toContain(updated)
    expect(JSON.stringify(requests[1]?.messages)).not.toContain(initial)
    expect(JSON.stringify(requests[2]?.messages)).not.toContain('Shared Bot memory')
    expect(JSON.stringify(requests[3]?.messages)).toContain(updated)
    expect(JSON.stringify(requests[4]?.messages)).not.toContain('Shared Bot memory')
    removeLocalMemory()
    expect(ctx.tools.get('super110_nearbot_memory', localWorker.agent)).toBeUndefined()
  } finally {
    await driver.dispose()
    for (const fiber of runtime.reverse()) await fiber.dispose()
  }
})

it('gives the Bot and its Worker the same current memory without leaking to another agent scope', async () => {
  const botToken = 'a'.repeat(64)
  const workerToken = 'b'.repeat(64)
  const botId = 'owned-bot'
  const requests: { token: string | undefined; input: MemoryOperation & { botId?: string } }[] = []
  const folder = new Map<string, MemoryFile>()
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const input = JSON.parse(Buffer.concat(chunks).toString()) as MemoryOperation & { botId?: string }
    const token = req.headers.authorization
    requests.push({ token, input })
    if (req.method !== 'POST' || req.url !== '/api/bridge/memory' ||
        !(token === `Bearer ${botToken}` && input.botId === botId || token === `Bearer ${workerToken}` && input.botId === undefined)) {
      res.writeHead(403).end()
      return
    }
    if (input.operation === 'list') {
      res.end(JSON.stringify([...folder.keys()]))
      return
    }
    const file = folder.get(input.name) ?? { name: input.name, body: '', revision: 0 }
    if (input.operation === 'read') {
      res.end(JSON.stringify(file))
      return
    }
    if (input.revision !== file.revision) {
      res.writeHead(409).end()
      return
    }
    const saved = { ...file, body: input.body, revision: file.revision + 1 }
    folder.set(saved.name, saved)
    res.end(JSON.stringify(saved))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('Expected a loopback server')
  const url = `http://127.0.0.1:${address.port}`
  const bot = new NearBotSource('control-bot', { url, token: botToken, managedBotId: botId }, {
    async ingest() {},
    log() {},
  })
  const bridge = new NearBotBridge({ url, token: workerToken })
  const ctx = new Context()
  const botKey = {}, workerKey = {}, unrelatedKey = {}
  const projections = ctx.plugin(SessionProjectionRegistry)
  const prompt = ctx.plugin(SystemPrompt, {})
  const tools = ctx.plugin(ToolsService)
  const runtime = ctx.plugin({ inject: ['tools', 'systemPrompt'], apply(scope: Context) { scope.tools.setRoot(passthroughToolRoot()) } })
  let botScope!: ReturnType<typeof createScope>
  let workerScope!: ReturnType<typeof createScope>
  try {
    await projections.await()
    await prompt.await()
    await tools.await()
    await runtime.await()
    botScope = createScope(runtime.ctx, botKey)
    workerScope = createScope(runtime.ctx, workerKey)
    await bot.start()
    const unloadMemory = installMemory(botScope.ctx, () => bot.memoryAccess)
    installMemory(workerScope.ctx, () => (operation, signal) => bridge.memory(operation, signal))
    const tool = 'super110_nearbot_memory'
    const botTool = botScope.ctx.tools.get(tool, botKey)
    const workerTool = botScope.ctx.tools.get(tool, workerKey)
    expect(botTool).toBeDefined()
    expect(workerTool).toBeDefined()
    expect(botScope.ctx.tools.get(tool, unrelatedKey)).toBeUndefined()
    const exec = { signal: new AbortController().signal } as ToolRunContext
    const initial = 'Use the {{literal}} notation in release notes.'
    await expect(botTool?.execute({ operation: 'write', name: 'MEMORY.md', body: initial, revision: 0 }, exec))
      .resolves.toMatchObject({ ok: true, file: { revision: 1 } })
    expect(renderContextSnapshot(await ctx.systemPrompt.assemble({ scope: workerKey }))).toContain(initial)
    expect(renderContextSnapshot(await ctx.systemPrompt.assemble({ scope: unrelatedKey }))).not.toContain(initial)
    expect(requests).toHaveLength(2)

    const updated = 'Use present tense in release notes.'
    await expect(workerTool?.execute({ operation: 'write', name: 'MEMORY.md', body: updated, revision: 1 }, exec))
      .resolves.toMatchObject({ ok: true, file: { revision: 2 } })
    const botContext = renderContextSnapshot(await ctx.systemPrompt.assemble({ scope: botKey }))
    expect(botContext).toContain(updated)
    expect(botContext).not.toContain(initial)
    await expect(botTool?.execute({ operation: 'list' }, exec)).resolves.toEqual({ ok: true, files: ['MEMORY.md'] })
    await expect(botTool?.execute({ operation: 'write', name: 'MEMORY.md', body: 'Stale', revision: 1 }, exec))
      .resolves.toMatchObject({ ok: false, error: expect.stringContaining('latest revision') })
    expect(folder.get('MEMORY.md')).toEqual({ name: 'MEMORY.md', body: updated, revision: 2 })
    unloadMemory()
    expect(botScope.ctx.tools.get(tool, botKey)).toBeUndefined()
    expect(renderContextSnapshot(await ctx.systemPrompt.assemble({ scope: botKey }))).not.toContain(updated)
    installMemory(botScope.ctx, () => bot.memoryAccess)
    expect(botScope.ctx.tools.get(tool, botKey)).toBeDefined()
    const reloaded = renderContextSnapshot(await ctx.systemPrompt.assemble({ scope: botKey }))
    expect(reloaded.split(updated)).toHaveLength(2)
  } finally {
    await Promise.all([bot.stop(), botScope.dispose(), workerScope.dispose()])
    await runtime.dispose()
    await tools.dispose()
    await prompt.dispose()
    await projections.dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
