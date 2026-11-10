/**
 * The long-connection end: the same job as the callback endpoint, without a port.
 *
 * Feishu frames its WebSocket transport as protobuf under a handshake only their
 * SDK speaks, so this adapter does not implement it — it drives the SDK through a
 * narrow factory instead. That split is what keeps this package testable and
 * deployable: a test supplies its own connection and never needs the SDK to be
 * installed, and a deployment that chose the callback mode never loads it.
 *
 * The factory is also the seam where the two transports become one: whatever
 * creates the connection only has to call {@link LongConnectionParams.onEvent}
 * with an event body, and the source treats it exactly like a payload that
 * arrived over HTTP.
 *
 * @module @super110/adaptor-feishu/socket
 */

import type { FeishuMessageEvent } from './wire.ts'

/** What the source needs to know about the link. */
export type LongConnectionState = 'connecting' | 'up' | 'down'

/** One openable, closeable transport. */
export interface LongConnection {
  /** Begin connecting. Resolves once an attempt has been made, not once it is up. */
  start(): Promise<void>
  /** Close and stop coming back. Idempotent. */
  stop(): Promise<void>
}

export interface LongConnectionParams {
  /** App id the platform authenticates the socket with. */
  readonly appId: string
  /** App secret, spent by the SDK's own handshake rather than by any code here. */
  readonly appSecret: string
  /** One event body per message, already dispatched by type. */
  readonly onEvent: (event: FeishuMessageEvent) => Promise<void>
  /** Every transition of the link, so the health card can tell the truth. */
  readonly onState: (state: LongConnectionState, detail?: string) => void
}

/** Builds connections. Injected so no test needs the vendor SDK. */
export interface LongConnectionFactory {
  create(params: LongConnectionParams): LongConnection
}

/**
 * How long the SDK may spend on one WebSocket handshake before the retry loop
 * takes over.
 *
 * Without a bound the handshake can hang indefinitely on a stuck DNS or NAT
 * path, and the link would report "connecting" forever instead of retrying.
 */
const HANDSHAKE_TIMEOUT_MS = 15_000

/**
 * The default factory: the vendor SDK, loaded when a connection actually starts.
 *
 * The import is dynamic on purpose. A deployment that runs the callback mode
 * must not need `@larksuiteoapi/node-sdk` present, and a unit test must not need
 * it either; both only ever reach this function by asking for a long connection.
 *
 * @returns a factory whose connections drive one SDK `WSClient`.
 */
export function sdkConnectionFactory(): LongConnectionFactory {
  return {
    create(params: LongConnectionParams): LongConnection {
      let client: { close(closeParams?: { force?: boolean }): void } | undefined
      let stopped = false
      const report = (state: LongConnectionState, detail?: string): void => {
        // A closed connection must not keep moving the health card: the source
        // has already set it to 'down, stopped' and a late SDK callback would
        // paint over that with 'connecting'.
        if (stopped) return
        params.onState(state, detail)
      }

      return {
        async start(): Promise<void> {
          report('connecting')
          const sdk = await import('@larksuiteoapi/node-sdk')
          // No verificationToken and no encryptKey: those belong to the HTTP
          // callback's trust fence. The socket authenticates with the app
          // credentials, so there is no envelope to decrypt and no token to
          // compare.
          const dispatcher = new sdk.EventDispatcher({ loggerLevel: sdk.LoggerLevel.info })
          dispatcher.register({
            'im.message.receive_v1': async (data) => {
              if (stopped) return
              // The SDK hands over the event body with the header fields
              // flattened onto it; the shared inbound path rebuilds the header.
              await params.onEvent(data as FeishuMessageEvent)
            },
          })
          const created = new sdk.WSClient({
            appId: params.appId,
            appSecret: params.appSecret,
            autoReconnect: true,
            handshakeTimeoutMs: HANDSHAKE_TIMEOUT_MS,
            onReady: () => report('up'),
            onReconnecting: () => report('connecting'),
            onReconnected: () => report('up'),
            onError: (error: Error) => report('down', error.message),
          })
          client = created
          await created.start({ eventDispatcher: dispatcher })
          // `start` resolves once the attempt has been made; `onReady` is what
          // says it worked. Reading the status covers the case where the
          // handshake finished before the callback ran.
          if (!stopped && created.getConnectionStatus().state === 'connected') report('up')
        },
        async stop(): Promise<void> {
          stopped = true
          const current = client
          client = undefined
          // Forced: the graceful close waits for the peer to answer, and a
          // supervisor stopping a plugin should not wait for a server that may
          // already be gone.
          current?.close({ force: true })
        },
      }
    },
  }
}
