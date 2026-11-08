import { describe, expect, it } from 'vitest'
import { describeSourceContract, describeToolContract } from '../src/testing/contract.ts'
import type { SourceFactory, SourceHost } from '../src/source/contract.ts'
import type { ThreadRef } from '../src/domain/model.ts'
import { replyTool } from '../src/tools/reply.ts'
import { ReplyOrchestrator } from '../src/outbound/reply.ts'
import { SourceRouter } from '../src/outbound/router.ts'

const thread: ThreadRef = { source: 'mem', instance: 'contract', channel: 'chat', channelId: '1' }

/** The smallest source that satisfies the contract, used to prove the suite bites. */
function memorySource(): SourceFactory {
  let host: SourceHost | undefined
  return {
    kind: 'mem',
    create(instance, _config, inbound) {
      host = inbound
      let live = false
      return {
        kind: 'mem',
        instance,
        start: async () => {
          live = true
        },
        stop: async () => {
          live = false
        },
        deliver: async () => {
          if (!live) throw new Error('mem: not started')
          host?.log('info', 'delivered')
          return { thread }
        },
      }
    },
  }
}

describeSourceContract({ describe, it }, {
  label: 'in-repo memory source',
  factory: memorySource(),
  config: {},
  thread,
})

describe('source contract suite', () => {
  it('rejects a source that never settles a delivery', async () => {
    const hanging: SourceFactory = {
      kind: 'hang',
      create: (instance) => ({
        kind: 'hang',
        instance,
        start: async () => {},
        stop: async () => {},
        deliver: () => new Promise(() => {}),
      }),
    }
    // The suite is only worth shipping if it fails on a bad implementation.
    const failures: string[] = []
    const runner = {
      describe: (_name: string, body: () => void) => body(),
      it: (name: string, body: () => Promise<void> | void) => {
        void Promise.resolve()
          .then(body)
          .catch(() => failures.push(name))
      },
    }
    describeSourceContract(runner, { label: 'hanging source', factory: hanging, config: {}, thread, stepTimeoutMs: 20 })
    await new Promise((resolve) => setTimeout(resolve, 120))
    expect(failures.length).toBeGreaterThan(0)
  })
})

describeToolContract({ describe, it }, {
  label: 'super110_reply',
  tool: replyTool({
    orchestrator: new ReplyOrchestrator(new SourceRouter(), { replyMaxChars: 60, longDocMinChars: 200 }),
    currentThread: () => thread,
    resolveThread: () => thread,
  }),
})
