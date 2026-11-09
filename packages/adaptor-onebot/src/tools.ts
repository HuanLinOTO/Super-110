/**
 * `super110_group_files` — what one QQ group keeps in its 群文件.
 *
 * A platform-shaped tool, and deliberately not a core one: 群文件 has no
 * analogue on the next adapter, so it lives where the platform does. It is
 * registered globally (`ctx.tools.register`), which is what puts it in front of
 * both the router and every worker without either being told about OneBot.
 *
 * Read-only. It lists file names and sizes and never fetches the bytes.
 *
 * @module @super110/adaptor-onebot/tools
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { GroupFileEntry, OneBotSource } from './source.ts'

export interface GroupFilesToolOptions {
  /** The configured instance, or undefined while the adapter is not running. */
  readonly source: () => OneBotSource | undefined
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
    async execute(args) {
      const source = options.source()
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
