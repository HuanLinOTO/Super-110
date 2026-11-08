/**
 * OneBot v11 source plugin.
 *
 * Registration is deliberately thin: the plugin hands a factory to
 * `ctx.super110` and asks it to start the configured instance. All the decisions
 * — whether a message may wake the model, where a reply goes — stay in the core,
 * so a second platform arrives as another package with the same shape.
 *
 * @module @super110/source-onebot
 */

import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type { SourceFactory } from '@super110/core'
import { OneBotSource } from './source.ts'

export * from './client.ts'
export * from './cq.ts'
export * from './normalize.ts'
export * from './reverse.ts'
export * from './source.ts'

export const name = 'super110-onebot'

/** The core owns admission and routing; this plugin only needs it to exist. */
export const inject = ['super110']

export interface Config {
  /**
   * Which side dials. `forward` connects out to {@link Config.endpoint}; `reverse`
   * listens on {@link Config.reverse} and lets the implementation connect in.
   */
  mode: 'forward' | 'reverse'
  /** Forward WebSocket endpoint of the OneBot implementation, e.g. `ws://127.0.0.1:3001`. */
  endpoint: string
  /** Access token the implementation expects, empty when it accepts anonymous clients. */
  token: string
  /** The bot's own QQ number; used to recognize `at` and to drop self-traffic. */
  selfId: string
  /** How long to wait before redialling after a drop. */
  reconnectDelayMs: number
  /** Per-action response timeout. */
  requestTimeoutMs: number
  /** Minimum gap between two outbound messages, to stay under flood control. */
  minSendIntervalMs: number
  /** Reverse mode: where the implementation dials in. Port 0 asks for a free one. */
  reverse: {
    host: string
    port: number
    path: string
  }
}

export const Config: Schema<Config> = Schema.object({
  mode: Schema.union(['forward', 'reverse']).default('forward'),
  endpoint: Schema.string().default(''),
  token: Schema.string().role('secret').default(''),
  selfId: Schema.string().default(''),
  reconnectDelayMs: Schema.natural().min(100).default(5000),
  requestTimeoutMs: Schema.natural().min(1000).default(15_000),
  minSendIntervalMs: Schema.natural().min(0).default(800),
  reverse: Schema.object({
    host: Schema.string().default('127.0.0.1'),
    port: Schema.natural().max(65_535).default(3002),
    path: Schema.string().default('/onebot'),
  }).default({ host: '127.0.0.1', port: 3002, path: '/onebot' }),
})

/** The instance name a single configured connection reports as. */
export const INSTANCE = 'default'

export function apply(ctx: Context, config: Config): void {
  const listening = config.mode === 'reverse'
  if (config.selfId === '' || (!listening && config.endpoint === '')) {
    // Loud, but not fatal: a profile may legitimately ship this row disabled and
    // fill the endpoint in later. Nothing is started, so nothing reconnects.
    console.warn('[super110/onebot] endpoint or selfId is empty; no connection will be made')
    return
  }

  const factory: SourceFactory = {
    kind: 'onebot',
    create: (instance, raw, host) => {
      const options = raw as Config
      return new OneBotSource(
        {
          instance,
          endpoint: options.endpoint,
          token: options.token,
          selfId: options.selfId,
          reconnectDelayMs: options.reconnectDelayMs,
          requestTimeoutMs: options.requestTimeoutMs,
          minSendIntervalMs: options.minSendIntervalMs,
          mode: options.mode,
          reverse: options.reverse,
        },
        host,
      )
    },
  }

  ctx.super110.registerSource(factory)

  ctx.effect(() => {
    let disposed = false
    void ctx.super110.startSource('onebot', INSTANCE, config).catch((error: unknown) => {
      if (!disposed) console.error('[super110/onebot] failed to start:', error)
    })
    return async () => {
      disposed = true
      await ctx.super110.stopSource('onebot', INSTANCE)
    }
  })
}
