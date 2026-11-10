/**
 * The receiving half: one HTTP endpoint the platform pushes events into.
 *
 * Feishu pushes, it does not let a bot ask. The alternative transport is a
 * long-lived WebSocket whose frames are protobuf under a private handshake only
 * the vendor SDK speaks; reimplementing that here would be a protocol guess
 * dressed up as support. So this adapter listens on a port and expects something
 * in front of it (a reverse proxy, a tunnel) to make that port reachable, which
 * is the one deployment cost the callback mode buys.
 *
 * Three jobs, in this order: prove the push is ours (verification token),
 * unwrap it if the console encrypts (Encrypt Key), and acknowledge fast.
 *
 * @module @super110/adaptor-feishu/callback
 */

import { createDecipheriv, createHash } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { FeishuCallbackPayload, FeishuEncryptedPayload, FeishuEventPayload, FeishuUrlVerification } from './wire.ts'

/**
 * One request, already read into text.
 *
 * The body arrives as the platform's own bytes rather than a parsed object:
 * encryption is applied to the text, so a caller that parsed first would have
 * nothing left to decrypt.
 */
export interface FeishuHttpRequest {
  /** Raw request body. */
  readonly body: string
}

/** What the endpoint answers. */
export interface FeishuHttpReply {
  readonly status: number
  readonly body: string
}

/** The one function an HTTP layer has to call. */
export type FeishuRequestHandler = (request: FeishuHttpRequest) => Promise<FeishuHttpReply>

/**
 * Where the endpoint gets its bytes from.
 *
 * An interface rather than raw `node:http` so a test can hand the handler a
 * body without opening a port: the interesting logic is the parsing, and a
 * socket in the way of it only adds flakiness.
 */
export interface FeishuListener {
  /** The address it listens on, for the status card. */
  readonly endpoint: string
  /** Begin accepting connections. Rejects when the port cannot be taken. */
  listen(handler: FeishuRequestHandler): Promise<void>
  /** Stop accepting and drop open connections. Idempotent. */
  close(): Promise<void>
}

export interface NodeListenerOptions {
  readonly host: string
  readonly port: number
  /** Path the console's event subscription points at. */
  readonly path: string
}

/** Body ceiling: an event push is a few kilobytes, and anything huge is not one. */
const MAX_BODY_BYTES = 1_048_576

/**
 * Listen with `node:http`.
 *
 * @param options - where to bind and which path to answer.
 * @returns a listener that can be started and stopped.
 */
export function nodeListener(options: NodeListenerOptions): FeishuListener {
  let server: Server | undefined
  const endpoint = 'http://' + options.host + ':' + String(options.port) + options.path
  return {
    endpoint,
    async listen(handler: FeishuRequestHandler): Promise<void> {
      if (server !== undefined) return
      const created = createServer((request: IncomingMessage, response: ServerResponse) => {
        void (async () => {
          if (request.method !== 'POST') {
            response.writeHead(405).end()
            return
          }
          // The query string is the platform's business, not ours; only the path
          // decides whether this endpoint is the one it meant.
          const path = (request.url ?? '/').split('?')[0] ?? '/'
          if (path !== options.path) {
            response.writeHead(404).end()
            return
          }
          let body: string
          try {
            body = await readBody(request)
          } catch (error) {
            response.writeHead(error instanceof BodyTooLarge ? 413 : 400).end()
            return
          }
          const reply = await handler({ body })
          response.writeHead(reply.status, { 'content-type': 'application/json; charset=utf-8' }).end(reply.body)
        })().catch(() => {
          if (!response.headersSent) response.writeHead(500)
          response.end()
        })
      })
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error): void => {
          // A port that could not be taken must not leave a half-open server
          // behind: the caller retries on the next start, and a leaked handle
          // per retry is how a long-running process runs out of them.
          created.close()
          reject(error)
        }
        created.once('error', onError)
        created.listen(options.port, options.host, () => {
          created.removeListener('error', onError)
          resolve()
        })
      })
      server = created
    },
    async close(): Promise<void> {
      const current = server
      server = undefined
      if (current === undefined) return
      await new Promise<void>((resolve) => {
        current.close(() => resolve())
        // `close` waits for keep-alive sockets; an idle one would hold shutdown
        // until the client gives up.
        current.closeIdleConnections()
      })
    },
  }
}

export interface CallbackOptions {
  /** The console's verification token; empty accepts a push without checking who sent it. */
  readonly verificationToken?: string
  /** The console's Encrypt Key; empty means pushes arrive in clear text. */
  readonly encryptKey?: string
  /** Called once per accepted event, after the platform has been acknowledged. */
  readonly onEvent: (payload: FeishuEventPayload) => Promise<void>
  /** Called when handling a push failed; the platform already got its 200. */
  readonly onError?: (error: unknown) => void
}

/** What went wrong while reading a push, in words the log can use. */
class BodyTooLarge extends Error {}

/**
 * Build the handler the endpoint calls.
 *
 * Acknowledging before handling is deliberate. The platform wants an answer
 * inside a few seconds or it retries, and a retry of something already accepted
 * is how one message becomes two; the cost is that a crash between the ack and
 * the work loses that event, which is the standing trade of every webhook. Work
 * still runs in arrival order, one at a time, so two messages cannot race into
 * the core out of order.
 *
 * @param options - how to trust a push and where an event goes.
 * @returns the handler, for {@link FeishuListener.listen}.
 */
export function createCallbackHandler(options: CallbackOptions): FeishuRequestHandler {
  let chain: Promise<void> = Promise.resolve()
  const enqueue = (run: () => Promise<void>): void => {
    chain = chain.then(run).catch((error: unknown) => {
      options.onError?.(error)
    })
  }

  const refuse = (status: number, why: string): FeishuHttpReply => ({ status, body: JSON.stringify({ error: why }) })

  return async (request: FeishuHttpRequest): Promise<FeishuHttpReply> => {
    let parsed: unknown
    try {
      parsed = JSON.parse(request.body)
    } catch {
      return refuse(400, 'the body is not JSON')
    }
    if (parsed === null || typeof parsed !== 'object') return refuse(400, 'the body is not a JSON object')
    let payload = parsed as FeishuCallbackPayload

    // An encrypted push wraps everything, including the address check, so
    // unwrapping has to happen before anything else can be read.
    const encrypted = payload as Partial<FeishuEncryptedPayload>
    if (typeof encrypted.encrypt === 'string' && encrypted.encrypt !== '') {
      const key = options.encryptKey ?? ''
      if (key === '') return refuse(400, 'the push is encrypted but no encryptKey is configured')
      let plaintext: string
      try {
        plaintext = decryptEnvelope(encrypted.encrypt, key)
      } catch {
        // Deliberately vague: the failure detail would describe the key schedule.
        return refuse(400, 'the push could not be decrypted')
      }
      try {
        payload = JSON.parse(plaintext) as FeishuCallbackPayload
      } catch {
        return refuse(400, 'the decrypted push is not JSON')
      }
    }

    const verification = payload as Partial<FeishuUrlVerification>
    if (verification.type === 'url_verification') {
      if (!tokenAccepted(verification.token, options.verificationToken)) return refuse(403, 'verification token mismatch')
      // The console is checking the address; answering the challenge is the
      // whole point and nothing is ingested.
      return { status: 200, body: JSON.stringify({ challenge: verification.challenge ?? '' }) }
    }

    const event = payload as FeishuEventPayload
    const header = event.header
    if (header === undefined || header.event_type === undefined) return refuse(400, 'the push carries no event header')
    if (!tokenAccepted(header.token, options.verificationToken)) return refuse(403, 'verification token mismatch')
    // Every event gets a 200, including the ones this adapter has no use for:
    // an error status would make the platform retry a message we simply do not
    // subscribe to.
    enqueue(() => options.onEvent(event))
    return { status: 200, body: '{"code":0}' }
  }
}

/**
 * Whether a push's token matches the configured one.
 *
 * No configured token means the operator left the door open; accepting is the
 * honest reading of "I did not set one", and the source warns about it at start.
 *
 * @param presented - the token the push carried.
 * @param configured - the configured token, possibly empty.
 * @returns true when the push may be trusted.
 */
function tokenAccepted(presented: string | undefined, configured: string | undefined): boolean {
  const expected = configured ?? ''
  if (expected === '') return true
  return presented === expected
}

/**
 * Decrypt one encrypted push.
 *
 * AES-256-CBC with the key being the SHA-256 of the Encrypt Key, and the first
 * 16 bytes of the decoded ciphertext being the IV — the layout the console
 * documents. Padding is PKCS#7, which the decipher strips.
 *
 * @param encrypt - the `encrypt` field, base64.
 * @param encryptKey - the console's Encrypt Key, as typed.
 * @returns the JSON text that was encrypted.
 * @throws when the bytes are not a valid ciphertext for that key.
 */
export function decryptEnvelope(encrypt: string, encryptKey: string): string {
  const key = createHash('sha256').update(encryptKey, 'utf8').digest()
  const ciphertext = Buffer.from(encrypt, 'base64')
  if (ciphertext.length <= 16) throw new Error('ciphertext too short')
  const iv = ciphertext.subarray(0, 16)
  const decipher = createDecipheriv('aes-256-cbc', key, iv)
  return Buffer.concat([decipher.update(ciphertext.subarray(16)), decipher.final()]).toString('utf8')
}

/** Read a request body, refusing one that is not plausibly an event push. */
async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = chunk as Buffer
    total += buffer.length
    if (total > MAX_BODY_BYTES) throw new BodyTooLarge('body too large')
    chunks.push(buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}
