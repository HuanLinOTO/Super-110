/**
 * A OneBot v11 implementation stand-in, for tests and for local dry runs.
 *
 * It stands in at the **protocol** layer rather than the network layer: instead
 * of listening on a port, it hands the source a socket-shaped object that speaks
 * the same JSON envelopes. That is enough to exercise every code path in the
 * source — connect, group lookup, inbound events, outbound actions — with no port,
 * no dependency and no flakiness from a real socket.
 *
 * @module @super110/adaptor-onebot/testing/mock-onebot
 */

import type { SocketFactory } from '../client.ts'

/** One action the source sent, as the implementation received it. */
export interface MockAction {
  readonly action: string
  readonly params: Record<string, unknown>
}

export interface MockOneBotOptions {
  /** The bot's own QQ number, echoed back on every event. */
  readonly selfId: string
  /** Group names to answer `get_group_info` with. Unknown groups answer with no name. */
  readonly groupNames?: Record<string, string>
  /** Force a non-zero retcode on outbound sends, to test failure handling. */
  readonly sendRetcode?: number
}

type Handler = (event: unknown) => void

/** A test waiting for an action that has not been sent yet. */
interface Waiter {
  readonly action: string
  resolve(entry: MockAction): void
}

/** How long {@link MockOneBot.waitForAction} waits by default. */
const DEFAULT_ACTION_TIMEOUT_MS = 2000

export class MockOneBot {
  /** Every action the source sent, in order. */
  readonly actions: MockAction[] = []
  private readonly handlers = new Map<string, Handler[]>()
  private readonly waiters = new Set<Waiter>()
  private readonly selfId: string
  private readonly groupNames: Record<string, string>
  private readonly sendRetcode: number
  private nextMessageId = 7000
  private readyState = 0

  constructor(options: MockOneBotOptions) {
    this.selfId = options.selfId
    this.groupNames = options.groupNames ?? {}
    this.sendRetcode = options.sendRetcode ?? 0
  }

  /** Hand this to `OneBotSource` as its `socketFactory`. */
  get factory(): SocketFactory {
    return () => this.connect()
  }

  /** The most recent action with this name, if the source sent one. */
  lastAction(action: string): MockAction | undefined {
    for (let i = this.actions.length - 1; i >= 0; i--) {
      const entry = this.actions[i]
      if (entry !== undefined && entry.action === action) return entry
    }
    return undefined
  }

  /** Every action with this name. */
  allActions(action: string): MockAction[] {
    return this.actions.filter((entry) => entry.action === action)
  }

  /**
   * Assert, right now, that the latest action is `action`.
   *
   * For the common shape of a delivery test: the source has already answered, so
   * there is nothing to wait for — either it did the thing or it did not.
   *
   * @returns the action, for assertions on its parameters.
   * @throws when nothing has been sent yet, or the latest action is another one.
   */
  expectAction(action: string): MockAction {
    const latest = this.actions[this.actions.length - 1]
    if (latest === undefined) {
      throw new Error(`onebot mock: expected "${action}" but no action was sent`)
    }
    if (latest.action !== action) {
      throw new Error(`onebot mock: expected the latest action to be "${action}", got "${latest.action}"`)
    }
    return latest
  }

  /**
   * Wait until an action named `action` has been sent.
   *
   * An action already recorded resolves immediately; otherwise this resolves with
   * the next one that arrives. It rejects once `timeoutMs` passes, because a test
   * that silently carried on after a missing action would assert nothing.
   *
   * @param action - OneBot action name to wait for.
   * @param timeoutMs - how long to wait before giving up.
   */
  waitForAction(action: string, timeoutMs = DEFAULT_ACTION_TIMEOUT_MS): Promise<MockAction> {
    const seen = this.lastAction(action)
    if (seen !== undefined) return Promise.resolve(seen)
    return new Promise<MockAction>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const waiter: Waiter = {
        action,
        resolve: (entry) => {
          if (timer !== undefined) clearTimeout(timer)
          resolve(entry)
        },
      }
      timer = setTimeout(() => {
        this.waiters.delete(waiter)
        reject(new Error(`onebot mock: no "${action}" action within ${timeoutMs}ms`))
      }, timeoutMs)
      this.waiters.add(waiter)
    })
  }

  /** Push one group message as if a member had sent it. */
  injectGroupMessage(input: {
    groupId: string | number
    userId: string | number
    text: string
    messageId?: string | number
    nickname?: string
    card?: string
    /** Pre-built CQ string, overriding `text`. */
    raw?: string
  }): void {
    this.emit({
      post_type: 'message',
      message_type: 'group',
      self_id: Number(this.selfId),
      message_id: input.messageId ?? this.nextMessageId++,
      group_id: Number(input.groupId),
      user_id: Number(input.userId),
      raw_message: input.raw ?? '[CQ:at,qq=' + this.selfId + '] ' + input.text,
      sender: {
        user_id: Number(input.userId),
        nickname: input.nickname ?? 'mock',
        ...(input.card === undefined ? {} : { card: input.card }),
      },
    })
  }

  /** Push one private message. */
  injectPrivateMessage(input: { userId: string | number; text: string; messageId?: string | number }): void {
    this.emit({
      post_type: 'message',
      message_type: 'private',
      self_id: Number(this.selfId),
      message_id: input.messageId ?? this.nextMessageId++,
      user_id: Number(input.userId),
      raw_message: input.text,
      sender: { user_id: Number(input.userId), nickname: 'mock' },
    })
  }

  /** Push an event the source is expected to ignore. */
  injectUnrelated(event: Record<string, unknown>): void {
    this.emit(event)
  }

  /** Close the connection from the implementation side. */
  disconnect(code = 1000): void {
    this.readyState = 3
    for (const handler of this.handlers.get('close') ?? []) handler({ code })
  }

  private connect(): {
    readonly readyState: number
    send(data: string): void
    close(code?: number): void
    addEventListener(type: 'open' | 'close' | 'error' | 'message', handler: Handler): void
  } {
    this.readyState = 0
    const socket = {
      get readyState() {
        return self.readyState
      },
      send: (data: string) => {
        this.receive(data)
      },
      close: () => {
        this.readyState = 3
      },
      addEventListener: (type: 'open' | 'close' | 'error' | 'message', handler: Handler) => {
        const list = this.handlers.get(type) ?? []
        list.push(handler)
        this.handlers.set(type, list)
        if (type === 'open') {
          setTimeout(() => {
            // A socket that never reaches OPEN makes the client refuse to send,
            // and the failure then looks like "the feature does nothing".
            this.readyState = 1
            handler({})
          }, 0)
        }
      },
    }
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this
    return socket
  }

  private receive(raw: string): void {
    let command: { action?: string; params?: Record<string, unknown>; echo?: number }
    try {
      command = JSON.parse(raw) as typeof command
    } catch {
      return
    }
    const action = command.action ?? ''
    const params = command.params ?? {}
    const entry: MockAction = { action, params }
    this.actions.push(entry)
    this.settleWaiters(entry)

    const data =
      action === 'get_group_info'
        ? { group_id: params['group_id'], group_name: this.groupNames[String(params['group_id'])] ?? '' }
        : { message_id: this.nextMessageId++ }
    const retcode = action === 'get_group_info' ? 0 : this.sendRetcode
    const payload = { status: retcode === 0 ? 'ok' : 'failed', retcode, data, echo: command.echo }
    setTimeout(() => this.emit(payload as unknown as Record<string, unknown>), 0)
  }

  /** Resolve every waiter this action satisfies. */
  private settleWaiters(entry: MockAction): void {
    for (const waiter of [...this.waiters]) {
      if (waiter.action !== entry.action) continue
      this.waiters.delete(waiter)
      waiter.resolve(entry)
    }
  }

  private emit(event: Record<string, unknown>): void {
    const data = JSON.stringify(event)
    for (const handler of this.handlers.get('message') ?? []) handler({ data })
  }
}
