/**
 * Contract suites for the two seams a package can plug into.
 *
 * These are shipped rather than kept in `tests/` because a new source or a new
 * tool is written in *another* package: the suite has to travel with the core,
 * or every author re-derives the same expectations and one of them gets it
 * wrong. They assert the parts the core actually depends on — not taste.
 *
 * The runner is injected (`describe`/`it`) so this module carries no test
 * framework dependency and can be imported from a plain script.
 *
 * @module @super110/core/testing/contract
 */

import assert from 'node:assert/strict'
import type { ThreadRef } from '../domain/model.ts'
import type { SourceFactory } from '../source/contract.ts'

export interface ContractRunner {
  describe(name: string, body: () => void): void
  it(name: string, body: () => Promise<void> | void): void
}

export interface SourceContractOptions {
  /** Human label for the suite: usually the implementation's name. */
  readonly label: string
  readonly factory: SourceFactory
  /** The factory's own configuration; the core treats it as opaque. */
  readonly config: unknown
  /** A thread this source owns, for the delivery case. */
  readonly thread: ThreadRef
  /** How long one step may take. Lowered by the suite's own tests, so they stay fast. */
  readonly stepTimeoutMs?: number
}

/** How long a contract step may take before it counts as hanging. */
const STEP_TIMEOUT_MS = 5000

function withTimeout<T>(promise: Promise<T>, label: string, limit: number): Promise<T> {
  return Promise.race([
    promise,
    new Promise<T>((_resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(label + ' did not settle within ' + String(limit) + 'ms')), limit)
      // The timer must not keep a process alive on its own.
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) timer.unref()
    }),
  ])
}

/**
 * Assert one {@link SourceFactory} honours the source contract.
 *
 * @param runner - the test framework's `describe` and `it`.
 * @param options - the factory, its config, and a thread it owns.
 */
export function describeSourceContract(runner: ContractRunner, options: SourceContractOptions): void {
  const limit = options.stepTimeoutMs ?? STEP_TIMEOUT_MS
  runner.describe('source contract: ' + options.label, () => {
    runner.it('declares a stable kind', () => {
      assert.equal(typeof options.factory.kind, 'string')
      assert.ok(options.factory.kind.length > 0, 'kind must not be empty')
      assert.match(options.factory.kind, /^[a-z][a-z0-9-]*$/, 'kind is used in routing keys, so it stays lowercase')
    })

    runner.it('reports the kind and instance it was created with', async () => {
      const source = await options.factory.create('contract', options.config, {
        ingest: async () => {},
        log: () => {},
      })
      assert.equal(source.kind, options.factory.kind)
      assert.equal(source.instance, 'contract')
      for (const method of ['start', 'stop', 'deliver'] as const) {
        assert.equal(typeof source[method], 'function', 'source must implement ' + method + '()')
      }
    })

    runner.it('stops idempotently', async () => {
      const source = await options.factory.create('contract', options.config, {
        ingest: async () => {},
        log: () => {},
      })
      await withTimeout(source.stop(), 'stop() before start()', limit)
      await withTimeout(source.start(), 'start()', limit)
      await withTimeout(source.stop(), 'first stop()', limit)
      // Twice, because a shutdown path and a config reload can both call it.
      await withTimeout(source.stop(), 'second stop()', limit)
    })

    runner.it('answers a delivery attempt instead of hanging when it is not listening', async () => {
      const source = await options.factory.create('contract', options.config, {
        ingest: async () => {},
        log: () => {},
      })
      // Before start: either refuse, or accept — what it must not do is never
      // settle, because the reply path awaits this.
      const attempt = source.deliver(options.thread, { text: 'contract' }).then(
        () => 'delivered',
        () => 'refused',
      )
      assert.equal(await withTimeout(attempt, 'deliver() before start()', limit), 'refused')
    })
  })
}

export interface ToolContractTarget {
  readonly name: string
  readonly description?: string
  readonly parameters?: Record<string, unknown>
  readonly output?: { readonly schema?: { readonly type?: string } }
  readonly execute?: unknown
}

export interface ToolContractOptions {
  readonly label: string
  readonly tool: ToolContractTarget
}

/**
 * Assert one model-facing tool is shaped the way the registry and the model
 * both require.
 *
 * @param runner - the test framework's `describe` and `it`.
 * @param options - the tool definition to inspect.
 */
export function describeToolContract(runner: ContractRunner, options: ToolContractOptions): void {
  const tool = options.tool
  runner.describe('tool contract: ' + options.label, () => {
    runner.it('names itself the way the model will call it', () => {
      assert.match(tool.name, /^[a-z][a-z0-9_]*$/)
    })

    runner.it('explains itself well enough to be chosen', () => {
      // A one-word description is how a tool ends up never called: the model
      // picks by description, not by name.
      assert.equal(typeof tool.description, 'string')
      assert.ok((tool.description ?? '').trim().length >= 20, 'description must say when to use the tool')
    })

    runner.it('declares a JSON-Schema parameter object', () => {
      // `defineTool` compiles the terse spec into JSON Schema before the registry
      // sees it, so this suite checks the compiled shape — the one the model is
      // actually handed.
      const parameters = tool.parameters as
        | { type?: string; properties?: Record<string, unknown>; required?: unknown }
        | undefined
      assert.equal(parameters?.type, 'object')
      const properties = parameters?.properties ?? {}
      assert.ok(Object.keys(properties).length > 0, 'a tool with no parameters cannot be called meaningfully')
      const required = parameters?.required
      if (Array.isArray(required)) {
        for (const name of required) {
          assert.ok(typeof name === 'string' && name in properties, 'required names must be declared: ' + String(name))
        }
      }
    })

    runner.it('declares a JSON result and can execute', () => {
      assert.equal(typeof tool.output?.schema, 'object')
      assert.equal(typeof tool.execute, 'function')
    })
  })
}
