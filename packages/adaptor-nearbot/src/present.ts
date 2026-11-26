import { constants } from 'node:fs'
import { open, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { errorMessage } from '@super110/core'
import { jsonOutput } from './tool-output.ts'

export const maxPresentedBytes = 8 << 20

/** The DSH home of this process: where presented files are read and inbound uploads land. */
export function dshHome(): string {
  return process.env.DSH_HOME?.trim() || join(homedir(), '.dsh')
}
const fileIdPattern = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i

export interface FileReference {
  id: string
  name: string
  mediaType: string
  size: number
}

export function isFileReference(value: unknown): value is FileReference {
  const file = value as Partial<FileReference> | null
  return typeof file?.id === 'string' && fileIdPattern.test(file.id) &&
    typeof file.name === 'string' && file.name.trim() !== '' && Buffer.byteLength(file.name) <= 200 &&
    typeof file.mediaType === 'string' && typeof file.size === 'number' &&
    Number.isInteger(file.size) && file.size > 0 && file.size <= maxPresentedBytes
}

function inside(root: string, path: string): boolean {
  const local = relative(root, path)
  return local !== '' && local !== '..' && !local.startsWith('..' + sep) && !isAbsolute(local)
}

export async function readPresentableFile(path: string, base: string, exports: readonly string[], signal: AbortSignal) {
  const home = await realpath(base)
  const absolute = resolve(base, path)
  if (!inside(resolve(base), absolute)) throw new Error('Choose a file inside the presentable output directory')
  const candidate = join(home, relative(resolve(base), absolute))
  const roots = exports.map((dir) => join(home, dir))
  const allowed = (file: string) => roots.some((root) => inside(root, file))
  if (!allowed(candidate)) throw new Error('Choose a file inside the presentable output directory')
  const actual = await realpath(candidate).catch(() => undefined)
  if (actual !== candidate) throw new Error('The file must exist and cannot be reached through a symbolic link')
  const name = basename(absolute).trim()
  if (!name || Buffer.byteLength(name) > 200 || /[/\\\p{Cc}]/u.test(name)) throw new Error('Invalid export filename')
  signal.throwIfAborted()
  const handle = await open(candidate, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const metadata = await handle.stat()
    if (!metadata.isFile() || metadata.nlink !== 1) throw new Error('Only regular output files can be presented')
    const openedPath = await realpath(process.platform === 'linux' ? '/proc/self/fd/' + handle.fd : candidate)
    if (!allowed(openedPath) || openedPath !== candidate) throw new Error('The opened file is outside the output directory')
    if (process.platform !== 'linux') {
      const current = await stat(openedPath)
      if (current.dev !== metadata.dev || current.ino !== metadata.ino) throw new Error('The file changed while opening')
    }
    if (metadata.size === 0 || metadata.size > maxPresentedBytes) throw new Error('Files must be nonempty and at most 8 MiB')
    const content = Buffer.alloc(metadata.size + 1)
    let offset = 0
    while (offset < content.length) {
      signal.throwIfAborted()
      const { bytesRead } = await handle.read(content, offset, content.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== metadata.size) throw new Error('The file changed while reading')
    return { name, content: content.subarray(0, offset) }
  } finally {
    await handle.close()
  }
}

export function presentFileTool(present: (input: { path?: string; fileId?: string }, sessionId: string, signal?: AbortSignal) => Promise<FileReference>,
  worker = false,
) {
  return defineTool({
    name: 'super110_nearbot_present_file',
    description: worker
      ? '将 Worker 工作目录中的交付文件上传到 NearBot Session，并把文件 ID 交给 Bot。应先用此工具上传，再汇报结果；不要只贴沙盒路径。'
      : '将用户要拿到的文件以卡片呈现在当前 NearBot 聊天，文件卡显示在本轮答复下方。先用 super110_reply 发出答复，再调用本工具；使用 Worker 报告中的 file_id 或 Bot 输出文件的 path，不要只贴沙盒路径。',
    parameters: {
      path: { type: 'string', ...(worker ? { required: true as const } : {}), description: worker
        ? 'Worker 工作目录中的文件路径，可以是相对路径或绝对路径。'
        : 'Bot 的 DSH_HOME 下 presented-files/ 或 super110/cards/ 内的文件路径。' },
      ...(worker ? {} : { file_id: { type: 'string' as const, description: 'Worker 报告中的文件 ID；与 path 二选一。' } }),
    },
    output: jsonOutput,
    async execute({ path, file_id }, exec) {
      try {
        const file = await present({ ...(typeof path === 'string' ? { path } : {}), ...(typeof file_id === 'string' ? { fileId: file_id } : {}) },
          String(exec?.agent?.id ?? ''), exec?.signal)
        return { ok: true, file_id: file.id, name: file.name, size: file.size }
      } catch (error) {
        return { ok: false, error: errorMessage(error) }
      }
    },
  })
}

export function validFileId(id: string): boolean {
  return fileIdPattern.test(id)
}

export function workerFileReport(body: string, files: readonly FileReference[] | undefined): string {
  if (!files?.length) return body
  const lines = ['【Worker 已上传的交付文件】']
  let size = 0
  for (const { id, name } of files) {
    const line = '- file_id=' + id + ' ' + JSON.stringify(name).replace(/[<>]/g, (char) => char === '<' ? '\\u003c' : '\\u003e')
    size += Buffer.byteLength(line) + 1
    if (size > 4000) {
      lines.push('（更多文件见 Worker Session。）')
      break
    }
    lines.push(line)
  }
  return body + '\n\n' + lines.join('\n')
}
