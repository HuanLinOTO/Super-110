import { createServer } from 'node:http'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { renderContextSnapshot, SystemPrompt } from '@deepseek-ai/dsh-system-prompt'
import { ToolsService, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import { expect, it } from 'vitest'
import { installMemory, type MemoryFile, type MemoryOperation } from '../src/memory.ts'
import { NearBotBridge, NearBotSource } from '../src/source.ts'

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
  const prompt = ctx.plugin(SystemPrompt, {})
  const tools = ctx.plugin(ToolsService)
  const runtime = ctx.plugin({ inject: ['tools', 'systemPrompt'], apply() {} })
  const botScope = createScope(runtime.ctx, botKey)
  const workerScope = createScope(runtime.ctx, workerKey)
  try {
    await prompt.await()
    await tools.await()
    await runtime.await()
    await bot.start()
    ctx.tools.setExecutor({
      describe: () => ({ schemas: [] }),
      async execute() { throw new Error('This test directly calls the memory tool definition') },
    })
    installMemory(botScope.ctx, () => bot.memoryAccess)
    installMemory(workerScope.ctx, () => (operation, signal) => bridge.memory(operation, signal))
    const tool = 'super110_nearbot_memory'
    const botTool = ctx.tools.get(tool, botKey)
    const workerTool = ctx.tools.get(tool, workerKey)
    expect(botTool).toBeDefined()
    expect(workerTool).toBeDefined()
    expect(ctx.tools.get(tool, unrelatedKey)).toBeUndefined()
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
  } finally {
    await Promise.all([bot.stop(), botScope.dispose(), workerScope.dispose()])
    await runtime.dispose()
    await tools.dispose()
    await prompt.dispose()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
})
