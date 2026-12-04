import { randomUUID } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { errorMessage, RecentTraffic, workerArtifactSchema, type AttachmentRef, type DeliverReceipt, type OutboundMessage, type Source, type SourceFactory, type SourceHost, type SourceStatus, type Super110, type ThreadRef, type WorkerArtifact } from '@super110/core'
import { DraftPacer } from './draft.ts'
import { memoryResult, type MemoryAccess, type MemoryOperation, type MemoryResult } from './memory.ts'
import { dshHome, isFileReference, readPresentableFile, validFileId, type FileReference } from './present.ts'

export const NEARBOT_KIND = 'nearbot'

export interface Credentials {
  url: string
  token: string
}

export interface MessageCommand {
  type: 'session.message'
  id: string
  leaseId: string
  botId: string
  sessionId: string
  body: string
  question?: { resultId: string; workerSessionId: string }
  /** Files the user uploaded with this message, fetched from `GET /api/bridge/uploads/{id}`. */
  attachments?: FileReference[]
}

/** The most uploads one chat message carries. */
export const MAX_MESSAGE_ATTACHMENTS = 5

type WakePayload =
  | { reason: 'schedule'; scheduleId: string; prompt: string; scheduledAt: string }
  | { reason: 'promise.due' | 'promise.worker_finished'; promiseId: string; outcome: string; dueAt: string; workerSessionId?: string; workerStatus?: string }

export type WakeCommand = Omit<MessageCommand, 'type' | 'body'> & { type: 'bot.wake'; wake: WakePayload }
export type WakeAction = 'promise.create' | 'promise.update' | 'promise.list' | 'schedule.create' | 'schedule.list' | 'schedule.delete'
type WakeResult = Record<string, string> | Record<string, string>[] | null

export interface WorkerResultCommand {
  type: 'worker.result'
  id: string
  leaseId: string
  botId: string
  sessionId: string
  requestId: string
  status: 'completed' | 'failed' | 'blocked'
  body: string
  /** Why a blocked Worker stopped: it lacks something, or waits for a decision. */
  milestone?: 'blocked' | 'decision'
  artifacts?: WorkerArtifact[]
  files?: FileReference[]
}

/** A milestone a Worker reported while it keeps working. */
export interface WorkerMilestoneCommand {
  type: 'worker.milestone'
  id: string
  leaseId: string
  botId: string
  sessionId: string
  requestId: string
  milestone: 'progress' | 'pr_opened'
  body: string
}

export interface PeerMessageCommand {
  type: 'bot.message'
  id: string
  leaseId: string
  botId: string
  fromBotId: string
  fromBotName: string
  threadId: string
  body: string
  replyToId?: string
}

export type BridgeCommand = MessageCommand | WakeCommand | WorkerResultCommand | WorkerMilestoneCommand | PeerMessageCommand |
  { type: 'bot.create'; id: string; leaseId: string; botId: string; name: string; persona: string; peerToken?: string; model?: { provider: string; model: string } } |
  { type: 'bot.update'; id: string; leaseId: string; botId: string; name: string; persona: string; peerToken?: string; model?: { provider: string; model: string }; clearModel?: true } |
  { type: 'bot.delete'; id: string; leaseId: string; botId: string }

interface BindingCredentials extends Credentials {
  managedBotId?: string
  peerToken?: string
}

interface Pending {
  readonly sessionId: string
  readonly linkedWorker?: string
  leaseId: string
  reply?: { readonly body: string; readonly thread: ThreadRef; readonly workerVerification?: OutboundMessage['workerVerification'] }
  sending?: Promise<void>
  delivered?: boolean
  draft?: DraftPacer
  draftFailed?: boolean
}

interface BindingState {
  readonly commands: Map<string, Pending>
  remoteBot?: string
  /** Control answered a preview with HTTP 400: it predates reply drafts. */
  draftsRefused?: boolean
}

export function nearBotFactory(): SourceFactory {
  const states = new WeakMap<BindingCredentials, BindingState>()
  return {
    kind: NEARBOT_KIND,
    create(instance, raw, host) {
      const credentials = raw as BindingCredentials
      let state = states.get(credentials)
      if (state === undefined) {
        state = { commands: new Map() }
        states.set(credentials, state)
      }
      return new NearBotSource(instance, credentials, host, state)
    },
  }
}

function readWake(raw: unknown): WakePayload | undefined {
  const { reason, scheduleId, prompt, scheduledAt, promiseId, outcome, dueAt, workerSessionId, workerStatus } = (raw ?? {}) as Record<string, unknown>
  if (reason === 'schedule' && typeof scheduleId === 'string' && typeof prompt === 'string' && typeof scheduledAt === 'string') {
    return { reason, scheduleId, prompt, scheduledAt }
  }
  if ((reason === 'promise.due' || reason === 'promise.worker_finished') && typeof promiseId === 'string' &&
      typeof outcome === 'string' && typeof dueAt === 'string' &&
      (workerSessionId === undefined || typeof workerSessionId === 'string') &&
      (workerStatus === undefined || typeof workerStatus === 'string')) {
    return { reason, promiseId, outcome, dueAt, ...(workerSessionId === undefined ? {} : { workerSessionId }),
      ...(workerStatus === undefined ? {} : { workerStatus }) }
  }
}

function wakeText(wake: WakePayload): string {
  if (wake.reason === 'schedule') {
    return `Scheduled run ${wake.scheduleId}, due ${wake.scheduledAt}. Run this task and report the outcome in this chat.\n\n${wake.prompt}`
  }
  const reason = wake.reason === 'promise.due' ? 'A recorded promise is due.' : 'The Worker linked to a recorded promise finished.'
  const worker = wake.workerSessionId === undefined ? '' : ` Worker session: ${wake.workerSessionId} (${wake.workerStatus ?? 'status unknown'}).`
  return `${reason} Promise ID: ${wake.promiseId}. Due: ${wake.dueAt}.${worker} Report back in this chat. Close the promise only if fulfilled; otherwise update the user and set a new deadline as appropriate.\n\nPromised outcome: ${wake.outcome}`
}

function readCommand(raw: unknown): BridgeCommand {
  const { type, id, leaseId, botId, sessionId, body, name, persona, model, clearModel, requestId, status, milestone, artifacts, files, fromBotId, fromBotName, threadId, replyToId, peerToken, wake, resultId, workerSessionId, attachments } = (raw ?? {}) as Record<string, unknown>
  if (type === 'worker.milestone' && typeof id === 'string' && id && typeof leaseId === 'string' && leaseId &&
      typeof botId === 'string' && botId && typeof sessionId === 'string' && sessionId && typeof requestId === 'string' && requestId &&
      (milestone === 'progress' || milestone === 'pr_opened') && typeof body === 'string' && body.trim()) {
    return { type, id, leaseId, botId, sessionId, requestId, milestone, body }
  }
  if (type === 'worker.result' && typeof id === 'string' && id && typeof leaseId === 'string' && leaseId &&
      typeof botId === 'string' && botId && typeof sessionId === 'string' && sessionId && typeof requestId === 'string' && requestId &&
      (status === 'completed' || status === 'failed' || status === 'blocked') && typeof body === 'string') {
    const envelope: WorkerResultCommand = { type, id, leaseId, botId, sessionId, requestId, status, body }
    if (status === 'blocked' && (milestone === 'blocked' || milestone === 'decision')) envelope.milestone = milestone
    if (files === undefined || (Array.isArray(files) && files.every(isFileReference))) {
      if (files !== undefined) envelope.files = files
      if (artifacts === undefined) return envelope
      const parsed = workerArtifactSchema.array().safeParse(artifacts)
      if (parsed.success) return { ...envelope, artifacts: parsed.data }
    }
  }
  if (typeof id === 'string' && id && typeof leaseId === 'string' && leaseId && typeof botId === 'string' && botId) {
    const envelope = { id, leaseId, botId }
    const uploads = attachments === undefined ? [] : Array.isArray(attachments) &&
      attachments.length <= MAX_MESSAGE_ATTACHMENTS && attachments.every(isFileReference) ? attachments : undefined
    if (type === 'session.message' && typeof sessionId === 'string' && sessionId && typeof body === 'string' && uploads !== undefined) {
      const message: MessageCommand = { ...envelope, type, sessionId, body, ...(uploads.length === 0 ? {} : { attachments: uploads }) }
      if (resultId === undefined && workerSessionId === undefined) return message
      if (typeof resultId === 'string' && resultId && typeof workerSessionId === 'string' && workerSessionId) {
        return { ...message, question: { resultId, workerSessionId } }
      }
    }
    if (type === 'bot.wake' && typeof sessionId === 'string' && sessionId) {
      const payload = readWake(wake)
      if (payload !== undefined) return { ...envelope, type, sessionId, wake: payload }
    }
    if (type === 'bot.message' && typeof fromBotId === 'string' && fromBotId && fromBotId !== botId &&
        typeof fromBotName === 'string' && typeof threadId === 'string' && threadId && typeof body === 'string' &&
        (replyToId === undefined || typeof replyToId === 'string' && replyToId)) {
      return { ...envelope, type, fromBotId, fromBotName, threadId, body, ...(replyToId === undefined ? {} : { replyToId }) }
    }
    if (type === 'bot.delete') return { ...envelope, type }
    if ((type === 'bot.create' || type === 'bot.update') && typeof name === 'string' && typeof persona === 'string') {
      const peer = typeof peerToken === 'string' ? { peerToken } : {}
      if (type === 'bot.update' && clearModel === true && model === undefined) return { ...envelope, type, name, persona, ...peer, clearModel }
      if (clearModel !== undefined) throw new Error('invalid NearBot model update')
      if (model === undefined) return { ...envelope, type, name, persona, ...peer }
      if (model && typeof model === 'object' && 'provider' in model && typeof model.provider === 'string' &&
          model.provider && 'model' in model && typeof model.model === 'string' && model.model) {
        return { ...envelope, type, name, persona, ...peer, model: { provider: model.provider, model: model.model } }
      }
    }
  }
  throw new Error('invalid NearBot command')
}

/** The most UTF-8 bytes NearBot accepts in one message, task or report body. */
export const NEARBOT_TEXT_LIMIT = 16_000

export function validateText(text: string, field: string, limit = NEARBOT_TEXT_LIMIT): string {
  text = text.trim()
  if (!text || Buffer.byteLength(text, 'utf8') > limit) {
    throw new Error(`NearBot ${field} must contain 1–${limit} UTF-8 bytes`)
  }
  return text
}

export function truncateUtf8(text: string, limit = NEARBOT_TEXT_LIMIT): string {
  if (Buffer.byteLength(text) <= limit) return text
  let bytes = 0
  let end = 0
  for (const char of text) {
    bytes += Buffer.byteLength(char)
    if (bytes > limit) break
    end += char.length
  }
  return text.slice(0, end)
}

export class NearBotBridge {
  readonly origin: string
  link: SourceStatus['link'] = 'down'
  detail: string | undefined

  constructor(private readonly config: Credentials, private readonly canClearModel = false) {
    let url: URL
    try {
      url = new URL(config.url)
    } catch {
      throw new Error('NearBot url must be an HTTP(S) origin')
    }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password ||
        url.pathname !== '/' || url.search || url.hash) {
      throw new Error('NearBot url must be an HTTP(S) origin')
    }
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
      throw new Error('NearBot requires HTTPS except on loopback')
    }
    this.origin = url.origin
  }

  async poll(signal: AbortSignal, accept: (command: BridgeCommand) => Promise<void>, warn: (message: string) => void): Promise<void> {
    return this.pollCommands(signal, readCommand, accept, warn)
  }

  async pollCommands<T>(
    signal: AbortSignal, parse: (raw: unknown) => T, accept: (command: T) => Promise<void>, warn: (message: string) => void,
  ): Promise<void> {
    let backoff = 1000
    while (!signal.aborted) {
      try {
        const res = await this.post('commands', signal, 20_000)
        if (res.status === 200) await accept(parse(await res.json().catch(() => undefined)))
        else if (res.status !== 204) await this.fail(res, 'commands')
        backoff = 1000
        this.link = 'up'
        this.detail = undefined
      } catch (error) {
        if (signal.aborted) break
        this.link = 'down'
        this.detail = errorMessage(error)
        warn(this.detail)
        await delay(backoff, undefined, { signal }).catch(() => {})
        backoff = Math.min(backoff * 2, 30_000)
      }
    }
  }

  async post(path: 'commands' | 'events', signal: AbortSignal | undefined, timeout: number, event?: object, peerToken?: string): Promise<Response> {
    return this.request(path, 'POST', signal, timeout, event === undefined ? undefined : JSON.stringify(event), 'application/json', peerToken)
  }

  async postIdempotent(path: 'events', signal: AbortSignal | undefined, timeout: number, event: object): Promise<Response> {
    const send = () => this.post(path, signal, timeout, event)
    return send().catch(async () => {
      signal?.throwIfAborted()
      await delay(400, undefined, signal === undefined ? undefined : { signal }).catch(() => {})
      signal?.throwIfAborted()
      return send()
    })
  }

  async memory(operation: MemoryOperation, signal?: AbortSignal, botId?: string): Promise<MemoryResult> {
    const response = await this.request('memory', 'POST', signal, 3_000, JSON.stringify({ ...operation, botId }), 'application/json')
    if (!response.ok) {
      if (![400, 404, 409].includes(response.status)) await this.fail(response, 'memory')
      await response.body?.cancel()
      if (response.status === 409) throw new Error('Memory changed. Read the latest revision and reconcile before writing again.')
      if (response.status === 404) throw new Error('NearBot memory file or Bot not found')
      throw new Error('Invalid memory request. Use MEMORY.md (up to 4 KiB) or a lowercase topic filename ending in .md (up to 8 KiB).')
    }
    return memoryResult(operation, await response.json().catch(() => undefined))
  }

  /** A short-lived credential for Control's model gateway. */
  async modelToken(signal?: AbortSignal): Promise<{ token: string; expiresIn: number }> {
    const response = await this.request('model-token', 'POST', signal, 10_000)
    if (response.status !== 200) await this.fail(response, 'model credential')
    const { token, expiresIn } = await response.json().catch(() => ({})) as { token?: unknown; expiresIn?: unknown }
    if (typeof token !== 'string' || token === '' || typeof expiresIn !== 'number' || !(expiresIn > 0)) {
      throw new Error('NearBot returned an invalid model credential')
    }
    return { token, expiresIn }
  }

  async peers(signal: AbortSignal, peerToken?: string): Promise<Response> {
    return this.request('peers', 'GET', signal, 10_000, undefined, undefined, peerToken)
  }

  async upload(
    kind: 'bot.chat.file' | 'worker.session.file', target: { botId: string } | { sessionId: string },
    file: Awaited<ReturnType<typeof readPresentableFile>>, signal: AbortSignal,
  ): Promise<FileReference> {
    const query = new URLSearchParams({ ...target, clientId: randomUUID(), name: file.name })
    const path = 'files/' + kind + '?' + query
    const send = () => this.request(path, 'POST', signal, 20_000, file.content, 'application/octet-stream')
    const response = await send().catch(async () => {
      signal.throwIfAborted()
      return send()
    })
    return this.fileReference(response)
  }

  /**
   * Save one chat upload as `<dir>/<name>`.
   *
   * @returns the absolute path of the saved file.
   */
  async download(file: FileReference, dir: string, name: string, signal: AbortSignal): Promise<string> {
    const response = await this.request('uploads/' + file.id, 'GET', signal, 30_000)
    if (response.status !== 200) await this.fail(response, 'upload download')
    const declared = Number(response.headers.get('content-length') ?? file.size)
    if (declared !== file.size) {
      await response.body?.cancel()
      throw new Error('NearBot upload ' + file.id + ' does not match its recorded size')
    }
    const content = Buffer.from(await response.arrayBuffer())
    if (content.length !== file.size) throw new Error('NearBot upload ' + file.id + ' does not match its recorded size')
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const path = join(dir, name)
    await writeFile(path, content, { mode: 0o600 })
    return path
  }

  /**
   * Ask the owner for a named credential. `unavailable` means this Control
   * stores no credentials, so the Worker has to ask in words instead.
   */
  async requestCredential(name: string, instructions: string, replace = false, signal?: AbortSignal): Promise<'pending' | 'provided' | 'unavailable'> {
    const response = await this.post('events', signal, 10_000, {
      type: 'credential.request', name, body: instructions, ...(replace ? { replace: true } : {}),
    })
    if (response.status === 503) {
      await response.body?.cancel()
      return 'unavailable'
    }
    if (response.status !== 200 && response.status !== 201) await this.fail(response, 'credential request')
    const { status } = await response.json() as { status?: unknown }
    if (status !== 'pending' && status !== 'provided') throw new Error('Invalid NearBot credential request response')
    return status
  }

  /** The value of a stored credential, or undefined while the owner has not provided it. */
  async credential(name: string, signal?: AbortSignal): Promise<string | undefined> {
    const response = await this.request('credentials/' + encodeURIComponent(name), 'GET', signal, 10_000)
    if (response.status === 404) {
      await response.body?.cancel()
      return undefined
    }
    if (response.status !== 200) await this.fail(response, 'credential read')
    const { value } = await response.json() as { value?: unknown }
    if (typeof value !== 'string' || value === '') throw new Error('Invalid NearBot credential')
    return value
  }

  async share(botId: string, fileId: string, signal: AbortSignal): Promise<FileReference> {
    if (!validFileId(fileId)) throw new Error('Use the file ID from the Worker report')
    return this.fileReference(await this.post('events', signal, 10_000, { type: 'bot.chat.file.present', botId, fileId }))
  }

  private async fileReference(response: Response): Promise<FileReference> {
    if (response.status !== 201) await this.fail(response, 'file presentation')
    const file: unknown = await response.json().catch(() => undefined)
    if (!isFileReference(file)) throw new Error('NearBot returned invalid presented file metadata')
    return file
  }

  private async request(path: string, method: 'POST' | 'GET', signal: AbortSignal | undefined, timeout: number, body?: BodyInit, contentType?: string, peerToken?: string): Promise<Response> {
    try {
      return await fetch(`${this.origin}/api/bridge/${path}`, {
        method,
        redirect: 'error',
        headers: {
          Authorization: `Bearer ${this.config.token}`,
          ...(path === 'commands' ? { 'X-NearBot-Bot-Wakes': '1' } : {}),
          ...(this.canClearModel && path === 'commands' ? { 'NearBot-Model-Clear': '1' } : {}),
          ...(peerToken === undefined ? {} : { 'X-NearBot-Peer-Token': peerToken }),
          ...(body === undefined || contentType === undefined ? {} : { 'Content-Type': contentType }),
        },
        ...(body === undefined ? {} : { body }),
        signal: signal === undefined ? AbortSignal.timeout(timeout) : AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      })
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause.message : undefined
      const detail = cause ? `${errorMessage(error)} (${cause})` : errorMessage(error)
      throw new Error(`NearBot ${path.split('/')[0]} request failed: ${detail}`)
    }
  }

  async fail(res: Response, operation: string): Promise<never> {
    await res.body?.cancel()
    throw new Error(`NearBot ${operation} returned HTTP ${res.status}`)
  }
}

export class NearBotSource implements Source {
  readonly kind = NEARBOT_KIND
  readonly replyByteLimit = NEARBOT_TEXT_LIMIT
  /** Every NearBot chat belongs to the Bot's own operator. */
  readonly runsCommands = true
  readonly channelStyle = '【NearBot】用一次 super110_reply 发完整的答复，不要主动推送进度或用它发附件。NearBot 网页直接渲染 Markdown：标题、列表、表格、代码块、$$…$$ 公式和 mermaid 图都写在答复正文里，不要用 md2img 渲染成图片。用户问正在运行的 Worker 做了什么时，先用 super110_peek，只读查看本聊天票据的最近操作，再总结给用户。要交给用户的文件，先用 super110_reply 发出完整答复，再用 super110_nearbot_present_file 呈现文件卡（可用 Worker 报告中的 file_id）；文件卡显示在答复下方，不要只贴沙盒路径。派 Worker 时，super110_dispatch 的 title 必须用用户的语言给任务取一个简短的名字，详细任务另写在 goal；用 announcement 告知即将开始的工作。用户在当前聊天里给进行中的 Worker 提建议或改方向时，用 super110_tell 转给对应的票据。Worker 报的进展和开了的 PR 会自己显示在聊天里，不必转述；Worker 卡住或等拍板时，仍要用 super110_reply 带 ticket_id 把问题发给用户。承诺之后回报结果时，用 super110_nearbot_promise 记录结果和截止时间；有关联的 Worker 时附上其 session ID。用户要求定期执行任务时，用 super110_nearbot_create_schedule。'
  private readonly bridge: NearBotBridge
  private readonly inbound = new RecentTraffic()
  private readonly outbound = new RecentTraffic()
  private abort: AbortController | undefined
  private loop: Promise<void> | undefined

  constructor(
    readonly instance: string,
    private readonly config: BindingCredentials,
    private readonly host: SourceHost,
    private readonly state: BindingState = { commands: new Map() },
  ) {
    this.bridge = new NearBotBridge(config)
  }

  status(): SourceStatus {
    return {
      link: this.bridge.link,
      ...(this.bridge.detail === undefined ? {} : { detail: this.bridge.detail }),
      endpoint: this.bridge.origin,
      inboundPerMinute: this.inbound.perMinute(),
      outboundPerMinute: this.outbound.perMinute(),
      ...(this.state.remoteBot === undefined ? {} : { self: { id: this.state.remoteBot, name: 'NearBot' } }),
    }
  }

  async start(): Promise<void> {
    if (this.abort !== undefined) return
    this.abort = new AbortController()
    this.bridge.detail = undefined
    this.bridge.link = this.config.managedBotId === undefined ? 'connecting' : 'up'
    if (this.config.managedBotId === undefined) {
      this.loop = this.bridge.poll(this.abort.signal, async (command) => {
        if (command.type === 'bot.message') {
          await this.acceptPeer(command)
          await this.ackPeer(command)
          return
        }
        if (command.type !== 'session.message' && command.type !== 'bot.wake') throw new Error('NearBot lifecycle commands require a sandbox token')
        await this.accept(command)
      }, (message) => this.host.log('warn', message))
    }
  }

  async stop(): Promise<void> {
    for (const command of this.state.commands.values()) {
      command.draft?.close()
      delete command.draft
    }
    this.abort?.abort()
    await this.loop
    this.abort = undefined
    this.loop = undefined
    this.bridge.link = 'down'
  }

  async accept(command: MessageCommand | WakeCommand, recover?: (thread: ThreadRef) => boolean | Promise<boolean>): Promise<void> {
    this.activeSignal()
    const remoteBot = this.config.managedBotId ?? this.state.remoteBot
    if (remoteBot !== undefined && remoteBot !== command.botId) {
      throw new Error('NearBot token returned a command for a different Bot')
    }
    this.state.remoteBot = command.botId
    const known = this.state.commands.get(command.id)
    if (known !== undefined) {
      if (known.sessionId !== command.sessionId) throw new Error('NearBot command changed session')
      known.leaseId = command.leaseId
      const reply = known.reply
      if (reply !== undefined && !known.delivered) {
        await known.sending?.catch(() => {})
        if (await this.sendReply(command.id, known, reply)) this.host.onReplyDelivered?.(reply.thread)
      }
      return
    }
    const linkedWorker = command.type === 'bot.wake' && command.wake.reason !== 'schedule' ? command.wake.workerSessionId : undefined
    this.state.commands.set(command.id, {
      sessionId: command.sessionId, leaseId: command.leaseId, ...(linkedWorker === undefined ? {} : { linkedWorker }),
    })
    this.inbound.hit()
    const thread = {
      ...(this.config.managedBotId === undefined ? {} : { botId: this.config.managedBotId }),
      source: this.kind, instance: this.instance, channel: 'session', channelId: command.sessionId, replyToMessageId: command.id,
    }
    if (command.type === 'session.message' && command.question !== undefined) {
      try {
        if (!await recover?.(thread)) {
          await this.deliver(thread, { text: 'This Worker is no longer waiting for this answer.' })
        }
      } catch (error) {
        if (this.state.commands.get(command.id)?.reply === undefined) this.state.commands.delete(command.id)
        throw error
      }
      return
    }
    if (await recover?.(thread)) return
    try {
      const { attachments, missing } = command.type === 'session.message'
        ? await this.receiveAttachments(command)
        : { attachments: [], missing: [] }
      const text = command.type === 'bot.wake' ? wakeText(command.wake) : command.body
      await this.host.ingest({
        eventId: command.id,
        thread,
        sender: command.type === 'bot.wake' ? { id: 'nearbot-control', name: 'NearBot scheduler' } : { id: command.sessionId, name: 'NearBot user' },
        text: [text, ...missing.map((name) => `[附件未能获取：${name}]`)].filter(Boolean).join('\n'),
        attachments,
        addressed: true,
        origin: command.type === 'bot.wake' ? 'wake' : 'person',
      })
    } catch (error) {
      this.state.commands.delete(command.id)
      throw error
    }
  }

  /**
   * Save the uploads of one chat message under `DSH_HOME/inbound/<commandId>/`.
   *
   * An upload that cannot be fetched does not cost the user the message: it
   * is reported by name so the model can ask for it again.
   */
  private async receiveAttachments(command: MessageCommand): Promise<{ attachments: AttachmentRef[]; missing: string[] }> {
    const files = command.attachments ?? []
    if (files.length === 0) return { attachments: [], missing: [] }
    if (!/^[\w-]+$/.test(command.id)) throw new Error('NearBot command ID cannot name an inbound directory')
    const dir = join(dshHome(), 'inbound', command.id)
    const signal = this.activeSignal()
    const used = new Set<string>()
    const attachments: AttachmentRef[] = []
    const missing: string[] = []
    const saved = await Promise.all(files.map((file) => {
      let name = /^\.{1,2}$|[/\\\p{Cc}]/u.test(file.name) ? file.id : file.name
      if (used.has(name)) name = file.id + '-' + name
      used.add(name)
      return this.bridge.download(file, dir, name, signal).catch((error: unknown) => {
        this.host.log('warn', 'NearBot upload ' + file.id + ' was not received: ' + errorMessage(error))
        return undefined
      })
    }))
    files.forEach((file, index) => {
      const path = saved[index]
      if (path === undefined) {
        missing.push(file.name)
        return
      }
      attachments.push({
        kind: /^image\/(?:png|jpeg|gif|webp)$/.test(file.mediaType) ? 'image' : 'file',
        path, name: file.name, mediaType: file.mediaType, bytes: file.size,
      })
    })
    return { attachments, missing }
  }

  linkedWakeWorker(thread: ThreadRef): string | undefined {
    if (thread.source !== this.kind || thread.instance !== this.instance ||
        thread.channel !== 'session' || thread.replyToMessageId === undefined) return undefined
    const command = this.state.commands.get(thread.replyToMessageId)
    return command?.sessionId === thread.channelId ? command.linkedWorker : undefined
  }

  async acceptPeer(command: PeerMessageCommand): Promise<void> {
    this.activeSignal()
    const remoteBot = this.config.managedBotId ?? this.state.remoteBot
    if (remoteBot !== undefined && remoteBot !== command.botId || command.botId === command.fromBotId) {
      throw new Error('NearBot peer message has an invalid Bot identity')
    }
    this.state.remoteBot = command.botId
    this.inbound.hit()
    await this.host.ingest({
      eventId: command.id,
      thread: {
        ...(this.config.managedBotId === undefined ? {} : { botId: this.config.managedBotId }),
        source: this.kind, instance: this.instance, channel: 'peer', channelId: command.threadId,
        channelName: `Peer ${command.fromBotName}`,
        ...(command.replyToId === undefined ? { replyToMessageId: command.id } : {}),
      },
      sender: { id: command.fromBotId, name: `Peer ${command.fromBotName}` },
      text: command.body,
      attachments: [],
      addressed: true,
      origin: 'peer',
    })
  }

  private async ackPeer(command: PeerMessageCommand): Promise<void> {
    const response = await this.bridge.post('events', this.activeSignal(), 10_000, {
      type: 'command.ack', commandId: command.id, leaseId: command.leaseId, ok: true,
    })
    if (response.status !== 204) await this.bridge.fail(response, 'peer acknowledgement')
  }

  setPeerToken(token: string): void {
    this.config.peerToken = token
  }

  async listPeers(): Promise<{ id: string; name: string }[]> {
    const response = await this.bridge.peers(this.activeSignal(), this.config.peerToken)
    if (response.status !== 200) await this.bridge.fail(response, 'peer list')
    const peers: unknown = await response.json()
    if (!Array.isArray(peers) || peers.some((peer) => typeof peer?.id !== 'string' || typeof peer?.name !== 'string')) {
      throw new Error('invalid NearBot peer list')
    }
    return peers.map(({ id, name }) => ({ id, name }))
  }

  async sendPeer(body: string, target: { toBotId?: string; replyToId?: string }): Promise<{ id: string; threadId: string }> {
    if (target.toBotId === undefined && target.replyToId === undefined) throw new Error('Provide a peer Bot ID or a peer request ID')
    const response = await this.bridge.post('events', this.activeSignal(), 10_000, {
      type: 'bot.message.send', ...target, body: validateText(body, 'peer message'),
      requestId: target.replyToId === undefined ? randomUUID() : `peer-reply:${target.replyToId}`,
    }, this.config.peerToken)
    if (response.status !== 201) await this.bridge.fail(response, 'peer message')
    const receipt = await response.json() as { id?: unknown; threadId?: unknown } | null
    if (typeof receipt?.id !== 'string' || typeof receipt.threadId !== 'string') throw new Error('invalid NearBot peer receipt')
    this.outbound.hit()
    return { id: receipt.id, threadId: receipt.threadId }
  }

  async deliver(thread: ThreadRef, message: OutboundMessage): Promise<DeliverReceipt> {
    if (thread.source !== this.kind || thread.instance !== this.instance) {
      throw new Error('thread does not belong to this NearBot source')
    }
    if (thread.channel === 'peer') {
      if (thread.replyToMessageId === undefined || message.progress || (message.attachments?.length ?? 0) > 0) {
        throw new Error('NearBot peer requests accept one plain-text reply')
      }
      const { id } = await this.sendPeer(message.text ?? '', { replyToId: thread.replyToMessageId })
      return { thread, messageId: id }
    }
    if (thread.channel !== 'session') throw new Error('thread does not belong to this NearBot source')
    const id = thread.replyToMessageId
    const command = id === undefined ? undefined : this.state.commands.get(id)
    if (id === undefined || command === undefined || command.sessionId !== thread.channelId || command.delivered) {
      throw new Error('no unanswered NearBot command for this reply')
    }
    if (message.progress || (message.attachments?.length ?? 0) > 0) {
      throw new Error('NearBot accepts one plain-text conclusion per command, without progress or attachments')
    }
    const body = validateText(message.text ?? '', 'reply')
    const workerVerification = message.workerVerification
    if (command.reply !== undefined && (command.reply.body !== body || command.reply.workerVerification !== workerVerification)) {
      throw new Error('a different NearBot reply is already pending for this command')
    }
    command.reply = { body, thread, ...(workerVerification === undefined ? {} : { workerVerification }) }
    command.draft?.close()
    delete command.draft
    await this.sendReply(id, command, command.reply)
    return { thread }
  }

  /**
   * Preview the reply being written for one chat command. Control shows it
   * under the user's message until the final `session.reply` replaces it.
   */
  draft(thread: ThreadRef, text: string): void {
    if (this.state.draftsRefused || thread.source !== this.kind || thread.instance !== this.instance ||
        thread.channel !== 'session' || thread.replyToMessageId === undefined) return
    const id = thread.replyToMessageId
    const command = this.state.commands.get(id)
    if (command?.sessionId !== thread.channelId || command.delivered || command.reply !== undefined) return
    const body = truncateUtf8(text.trim())
    if (body === '') return
    command.draft ??= new DraftPacer((draft) => this.sendDraft(id, command, draft))
    command.draft.push(body)
  }

  private async sendDraft(id: string, command: Pending, body: string): Promise<void> {
    if (this.state.draftsRefused || command.delivered || command.reply !== undefined) return
    try {
      const response = await this.bridge.post('events', this.activeSignal(), 5_000, {
        type: 'session.reply.draft', commandId: id, leaseId: command.leaseId, body,
      })
      await response.body?.cancel()
      if (response.status === 204) return
      if (response.status === 400) {
        this.state.draftsRefused = true
        this.host.log('debug', 'NearBot Control does not accept reply drafts; live reply previews are disabled')
        return
      }
      throw new Error(`NearBot reply draft returned HTTP ${response.status}`)
    } catch (error) {
      if (command.draftFailed) return
      command.draftFailed = true
      this.host.log('debug', errorMessage(error))
    }
  }

  private async sendReply(id: string, command: Pending, { body, workerVerification }: NonNullable<Pending['reply']>): Promise<boolean> {
    if (command.delivered) return false
    if (command.sending !== undefined) {
      await command.sending
      return false
    }
    const signal = this.activeSignal()
    const sending = (async () => {
      const event = {
        type: 'session.reply', commandId: id, leaseId: command.leaseId, body,
      }
      let res = await this.bridge.post('events', signal, 10_000,
        workerVerification === undefined ? event : { ...event, workerVerification })
      if (workerVerification !== undefined && res.status === 400) {
        const problem = await res.json().catch(() => undefined) as { error?: string } | undefined
        if (problem?.error !== 'invalid JSON body') throw new Error('NearBot reply returned HTTP 400')
        res = await this.bridge.post('events', signal, 10_000, event)
      }
      if (res.status !== 204) await this.bridge.fail(res, 'reply')
      command.delivered = true
      delete command.reply
      this.outbound.hit()
    })()
    command.sending = sending
    try {
      await sending
      return true
    } finally {
      delete command.sending
    }
  }

  async requestApproval(title: string, body: string): Promise<string> {
    if (this.config.managedBotId !== undefined) throw new Error('NearBot approvals require a Bot-scoped token')
    const res = await this.bridge.post('events', this.activeSignal(), 10_000, {
      type: 'approval.request', title: validateText(title, 'approval title', 200),
      body: validateText(body, 'approval body'),
    })
    if (res.status !== 201) await this.bridge.fail(res, 'approval')
    const data = await res.json().catch(() => undefined) as { id?: unknown } | undefined
    if (typeof data?.id !== 'string') throw new Error('invalid NearBot approval response')
    return data.id
  }

  async manageWake(action: WakeAction, data: object, callSignal?: AbortSignal): Promise<WakeResult> {
    const botId = this.config.managedBotId ?? this.state.remoteBot
    if (botId === undefined) throw new Error('No NearBot chat is bound to this agent')
    const active = this.activeSignal()
    const signal = callSignal === undefined ? active : AbortSignal.any([active, callSignal])
    const response = await this.bridge.post('events', signal, 10_000, { type: `bot.wake.${action}`, botId, wake: data })
    if (response.status === 204) return null
    if (!response.ok) {
      const data: unknown = await response.json().catch(() => undefined)
      if (data && typeof data === 'object' && 'error' in data && typeof data.error === 'string') {
        throw new Error(data.error)
      }
      if (response.status === 404 || response.status === 405) throw new Error('This NearBot Control does not support promises and schedules yet.')
      throw new Error(`NearBot wake management failed (HTTP ${response.status})`)
    }
    return response.json()
  }

  get memoryAccess(): MemoryAccess | undefined {
    const botId = this.config.managedBotId ?? this.state.remoteBot
    const active = this.abort?.signal
    if (botId === undefined || active === undefined || active.aborted) return undefined
    return (operation, signal) => this.bridge.memory(operation, signal === undefined ? active : AbortSignal.any([active, signal]), botId)
  }

  async presentFile({ path, fileId }: { path?: string; fileId?: string }, home: string, callSignal?: AbortSignal): Promise<FileReference> {
    if ((path === undefined) === (fileId === undefined) || path?.trim() === '' || fileId?.trim() === '') {
      throw new Error('Supply exactly one of path or file_id')
    }
    const botId = this.config.managedBotId ?? this.state.remoteBot
    if (botId === undefined) throw new Error('No NearBot chat is bound to this agent')
    const active = this.activeSignal()
    const signal = callSignal === undefined ? active : AbortSignal.any([active, callSignal])
    if (fileId !== undefined) return this.bridge.share(botId, fileId, signal)
    if (path === undefined) throw new Error('A file path is required')
    const file = await readPresentableFile(path, home, ['presented-files', 'super110/cards'], signal)
    return this.bridge.upload('bot.chat.file', { botId }, file, signal)
  }

  private activeSignal(): AbortSignal {
    if (this.abort === undefined || this.abort.signal.aborted) throw new Error('NearBot source is stopped')
    return this.abort.signal
  }

}

/** The NearBot source serving one session, when exactly one does. */
export function sessionSource(
  service: Super110, sessionId: string, options?: Parameters<Super110['sourceForSession']>[2],
): NearBotSource | undefined {
  const source = service.sourceForSession(sessionId, NEARBOT_KIND, options)
  return source instanceof NearBotSource ? source : undefined
}

/**
 * The NearBot chat a resident session may present files to: the one its
 * current turn answers. A file card belongs below the answer it accompanies,
 * so the turn stays open for presentation after its conclusion went out.
 */
export function presentationSource(service: Super110, sessionId: string): NearBotSource | undefined {
  return sessionSource(service, sessionId, { requireCurrentTurn: true, channel: 'session', allowRepliedTurn: true })
}
