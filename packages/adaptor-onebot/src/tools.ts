/**
 * The platform-shaped tools: what QQ can do that no other platform can.
 *
 * @remarks
 * Two of them, and the split is the answer to "why not one":
 *
 * - `super110_group_files` is the list a person reads — names, sizes, uploaders.
 * - `super110_onebot` is the whole interface, as one call: everything the
 *   formatted wrapper does not cover, plus everything the wrapper covers and
 *   filters away.
 *
 * Both are registered globally (`ctx.tools.register`), which is what puts them
 * in front of the router and every worker without either being told about
 * OneBot. Neither is part of the core `Source` contract: 群文件 and 禁言 have no
 * analogue on the next adapter.
 *
 * @module @super110/adaptor-onebot/tools
 */

import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { ONEBOT_ACTIONS, suggestActions } from './actions.ts'
import type { GroupFileEntry, OneBotSource } from './source.ts'
import type { OneBotResponse } from './transport.ts'

export interface GroupFilesToolOptions {
  /** The configured instance, or undefined while the adapter is not running. */
  readonly source: (sessionId: string) => OneBotSource | undefined
}

/** How many rows one call returns when the caller does not say. */
const DEFAULT_LIMIT = 50
/** Ceiling on one call, so a group with 4000 files cannot fill a context. */
const MAX_LIMIT = 200

/** A size a person reads at a glance, because raw bytes tell nobody anything. */
function sizeOf(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
}

/** The day a file landed, in local time; the hour is noise in a file list. */
function dayOf(at: number | undefined): string | undefined {
  if (at === undefined) return undefined
  const date = new Date(at)
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function groupFilesTool(options: GroupFilesToolOptions) {
  return defineTool({
    name: 'super110_group_files',
    description:
      '列出一个 QQ 群的群文件：里面放了哪些资料、各多大、谁传的、什么时候传的。只读，不下载也不发送。',
    parameters: {
      group_id: {
        type: 'string',
        required: true,
        description: '群号。就是会话里的 channel_id，一串数字。',
      },
      count: {
        type: 'number',
        description: `可选。最多要几个，默认 ${DEFAULT_LIMIT}，最多 ${MAX_LIMIT}。`,
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const source = options.source(String(exec?.agent?.id ?? ''))
      if (source === undefined) {
        return { ok: false, reason: 'offline', message: 'OneBot 适配器没在跑（端点或机器人 QQ 没配），读不到群文件。' }
      }
      const groupId = String(args.group_id ?? '').trim()
      if (!/^\d+$/.test(groupId)) {
        return { ok: false, reason: 'bad-group', message: `group_id="${groupId}" 不是一个群号。` }
      }
      const asked = Number(args.count ?? DEFAULT_LIMIT)
      const limit = Number.isFinite(asked) ? Math.min(Math.max(Math.trunc(asked), 1), MAX_LIMIT) : DEFAULT_LIMIT
      let files: readonly GroupFileEntry[]
      try {
        files = await source.groupFiles(groupId)
      } catch (error: unknown) {
        return { ok: false, reason: 'unreadable', message: error instanceof Error ? error.message : String(error) }
      }
      const shown = files.slice(0, limit)
      return {
        ok: true,
        group_id: groupId,
        // Total, not page size: "有 312 个文件，这是前 50 个" is an answer; a bare
        // list of 50 reads as the whole thing.
        total: files.length,
        count: shown.length,
        files: shown.map((entry) => {
          const day = dayOf(entry.uploadedAt)
          return {
            id: entry.id,
            name: entry.name,
            size: sizeOf(entry.bytes),
            ...(day === undefined ? {} : { uploaded_at: day }),
            ...(entry.uploaderName === undefined ? {} : { uploader: entry.uploaderName }),
            ...(entry.downloads === undefined ? {} : { downloads: entry.downloads }),
          }
        }),
        ...(files.length === 0 ? { note: '这个群的群文件是空的。' } : {}),
      }
    },
  })
}

export interface OnebotToolOptions {
  /** The configured instance, or undefined while the adapter is not running. */
  readonly source: (sessionId: string) => OneBotSource | undefined
  /**
   * Actions this deployment refuses outright.
   *
   * A gateway is the QQ account's whole permission set, so the few things that
   * cannot be undone from the outside — the bot leaving, the bot restarting, a
   * friend deleted — are named here instead of being left to judgement. The
   * rest of the list is allowed because it is either read-only, reversible
   * (a mute can be lifted, a kicked member re-invited), or visible enough that
   * its own result explains it.
   */
  readonly denied: readonly string[] | ((source: OneBotSource) => readonly string[])
}

/**
 * How much of one response body reaches the model.
 *
 * `get_group_member_list` on a busy group answers with hundreds of kilobytes,
 * and a context is the wrong place to find that out. 24 KB holds a few hundred
 * rows of anything this tool returns.
 */
const MAX_DATA_CHARS = 24 * 1024

/** A response body that fits, or a prefix of it that does, plus why. */
interface Clipped {
  readonly data: JsonValue
  readonly note?: string
}

/**
 * Shrink an oversized body to something a context can hold.
 *
 * A list is cut to a prefix and says how many rows it held, because "312 个
 * 成员，这是前 40 个" is an answer while a bare list of 40 reads as the whole
 * group. Anything else is cut to a text prefix: guessing which field of an
 * arbitrary object matters would be worse than showing the shape and saying
 * where it stopped.
 *
 * @param data - the action's `data`.
 * @returns the body, and a note when it is not the whole thing.
 */
function clipData(data: unknown): Clipped {
  if (data === undefined || data === null) return { data: null }
  const text = JSON.stringify(data)
  const size = text.length
  if (size <= MAX_DATA_CHARS) return { data: data as JsonValue }
  if (Array.isArray(data)) {
    let kept = data as JsonValue[]
    while (kept.length > 1 && JSON.stringify(kept).length > MAX_DATA_CHARS) {
      kept = kept.slice(0, Math.max(1, Math.floor(kept.length / 2)))
    }
    return {
      data: kept,
      note: '返回 ' + String(data.length) + ' 条，共 ' + size + ' 字节，超过单次上限，只给了前 ' + String(kept.length) + ' 条；要更多就用更具体的参数把范围缩小。',
    }
  }
  return {
    data: text.slice(0, MAX_DATA_CHARS),
    note: '返回 ' + size + ' 字节，超过单次上限，这是前 ' + String(MAX_DATA_CHARS) + ' 字节的原文；用更具体的参数把范围缩小。',
  }
}

/** The one sentence a failed call deserves, whichever field carries it. */
function failureOf(response: OneBotResponse): string {
  return response.wording ?? response.message ?? response.status
}

/**
 * Read the `params` argument as an object, whatever shape the model sent.
 *
 * Models serialize a nested argument surprisingly often — literally
 * `"{\"group_id\": \"1\"}"` — and every one of those calls used to bounce as
 * `bad-params` with the parameters sitting in plain sight inside the string. The
 * intent is unambiguous there, so it is parsed instead of refused; a string that
 * is not JSON still gets a sentence explaining what was expected.
 *
 * @param raw - whatever arrived in `params`.
 * @returns the parameters, or the message to answer with when it is not one.
 */
function paramsOf(raw: unknown): Record<string, unknown> | string {
  if (raw === undefined || raw === null) return {}
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed === '') return {}
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // Falls through to the sentence below.
    }
    return 'params 要是一个对象：例如 { "group_id": "747348481" }。传进来的那段字符串不是 JSON 对象。'
  }
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw as Record<string, unknown>
  return 'params 要是一个对象（键值对），不是数组也不是数字。'
}

/**
 * The QQ interface as a single tool.
 *
 * The description carries the boundary rather than the parameter list: a model
 * choosing between this and `super110_reply` needs to know that answering a
 * person goes through reply (which splits, renders and audits), while a platform
 * action nobody wrapped goes here.
 *
 * @param options - the live instance, and the actions this deployment refuses.
 */
export function onebotTool(options: OnebotToolOptions) {
  return defineTool({
    name: 'super110_onebot',
    description:
      '调 QQ 平台（OneBot v11 / NapCat）的原生接口：禁言、踢人、改群名片、撤回、贴表情、审批加群、查群成员、管群文件……'
      + '凡是 super110_reply / super110_history / super110_forward / super110_group_files 覆盖不到的 QQ 动作，都用它。'
      + '给群里或某个人发聊天内容仍然用 super110_reply —— 它负责拆段、长文转图与审计。'
      + '动作名是小写下划线，如 set_group_ban；参数原样传给实现。动作清单与参数见 skill onebot。',
    parameters: {
      action: {
        type: 'string',
        required: true,
        description: 'OneBot 动作名，例如 set_group_ban、get_group_member_list、send_group_msg。',
      },
      params: {
        // Free-form JSON, not `type: 'object'`, and the difference matters: an
        // object schema is validated before `execute` runs, so a model that
        // serializes the object into a string never reaches the code that could
        // accept it — it gets the framework's "must be an object" instead. Here
        // the shape is handled below, where the intent is still readable.
        type: 'json',
        description:
          '该动作自己的参数对象，直接给对象（不要把对象序列化成字符串），例如'
          + ' { group_id: "747348481", user_id: "1234567", duration: 60 }。没有参数就省略。',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const source = options.source(String(exec?.agent?.id ?? ''))
      if (source === undefined) {
        return { ok: false, reason: 'offline', message: 'OneBot 适配器没在跑（端点或机器人 QQ 没配），调不到平台接口。' } as unknown as JsonValue
      }
      const action = String(args.action ?? '').trim()
      if (action === '') {
        return { ok: false, reason: 'bad-action', message: 'action 不能是空的；动作名是小写下划线，例如 get_group_list。' } as unknown as JsonValue
      }
      const denied = typeof options.denied === 'function' ? options.denied(source) : options.denied
      if (denied.includes(action)) {
        return {
          ok: false,
          reason: 'denied',
          message: action + ' 在 deniedActions 里：这个动作做了就没法从外面撤销，要放行得改配置。',
        } as unknown as JsonValue
      }
      const params = paramsOf(args.params as unknown)
      if (typeof params === 'string') {
        return { ok: false, reason: 'bad-params', message: params } as unknown as JsonValue
      }

      let response: OneBotResponse
      try {
        response = await source.call(action, params)
      } catch (error: unknown) {
        return {
          ok: false,
          reason: 'failed',
          message: error instanceof Error ? error.message : String(error),
        } as unknown as JsonValue
      }

      const ok = response.retcode === 0
      const clipped = clipData(response.data)
      // A typo is the one failure worth a suggestion: the action is right there
      // in the request, and "retcode 1404" tells nobody which name it meant.
      const suggestions = ok || ONEBOT_ACTIONS.includes(action) ? [] : suggestActions(action)
      const failure = ok ? undefined : failureOf(response)
      return {
        ok,
        retcode: response.retcode,
        data: clipped.data,
        ...(clipped.note === undefined ? {} : { note: clipped.note }),
        ...(failure === undefined ? {} : { error: failure }),
        ...(suggestions.length === 0 ? {} : { suggestion: action + ' 不在已知动作清单里，是不是 ' + suggestions.join(' 或 ') + '？' }),
      } as unknown as JsonValue
    },
  })
}
