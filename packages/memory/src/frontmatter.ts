/**
 * The YAML subset a memory file actually uses.
 *
 * A topic is a markdown file with a small frontmatter block, and every reader of
 * it — recall, the dreaming process, a person with an editor — sees the same
 * five kinds of line: a scalar, a scalar with quotes, a list of scalars, a list
 * of inline objects (`{ id, role }`), and nothing else. A YAML library would
 * bring a parser, a schema and a failure mode for the other ninety percent, so
 * this file parses exactly what the format promises and treats everything else
 * as text.
 *
 * Being short is also what makes it *total*: an unparseable block is not an
 * error, it is a file whose body starts at the top. A memory tree written by a
 * person and a memory tree written by a model must both be readable.
 *
 * @module @super110/memory/frontmatter
 */

/** One piece of evidence: which recorded event supports a topic, and who said it. */
export interface FrontmatterItem {
  /** Id of the recorded event, used to walk back to the original transcript. */
  readonly id: string
  /** `owner` | `member` | `tool` | `web`, when the writer knew it. */
  readonly role?: string
}

/** A frontmatter value: a scalar, or a list whose items are all evidence-shaped. */
export type FrontmatterValue = string | readonly FrontmatterItem[]

/** The parsed block, keyed by the names the writer used. */
export type Frontmatter = Readonly<Record<string, FrontmatterValue>>

export interface ParsedFile {
  readonly meta: Frontmatter
  /** Everything after the closing `---`, verbatim. */
  readonly body: string
}

/**
 * Parse the frontmatter block at the top of a memory file.
 *
 * @param text - the whole file.
 * @returns the keyed block and the body. A file without a block yields an empty
 *   map and the original text, which is also what a file with a broken block
 *   gets: content is never lost to a parse failure.
 */
export function parseFrontmatter(text: string): ParsedFile {
  const source = text.replace(/\r\n/g, '\n')
  const match = /^---\n([\s\S]*?)\n--- *(?:\n|$)/.exec(source)
  if (match === null) return { meta: {}, body: source }
  return { meta: parseBlock(match[1] ?? ''), body: source.slice(match[0].length) }
}

function parseBlock(block: string): Frontmatter {
  const meta: Record<string, FrontmatterValue> = {}
  const lists: Record<string, FrontmatterItem[]> = {}
  let listKey: string | undefined

  for (const raw of block.split('\n')) {
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) continue

    const item = /^\s+-\s+(.*)$/.exec(raw)
    if (item !== null) {
      // A list item with no key above it is a stray dash, not a value.
      if (listKey === undefined) continue
      const entry = parseItem(item[1] ?? '')
      if (entry !== undefined) lists[listKey]?.push(entry)
      continue
    }

    const pair = /^([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(raw)
    if (pair === null) {
      // Anything else (a nested map, a continuation line) ends the current list.
      listKey = undefined
      continue
    }
    const key = pair[1] ?? ''
    const value = (pair[2] ?? '').trim()
    if (value === '') {
      lists[key] = []
      meta[key] = lists[key]
      listKey = key
      continue
    }
    meta[key] = unquote(value)
    listKey = undefined
  }
  return meta
}

/** One list entry: `evt_7f2a` or `{ id: evt_7f2a, role: owner }`. */
function parseItem(text: string): FrontmatterItem | undefined {
  const trimmed = text.trim()
  const inner = /^\{(.*)\}$/.exec(trimmed)?.[1]
  if (inner === undefined) {
    const id = unquote(trimmed)
    return id === '' ? undefined : { id }
  }
  const fields: Record<string, string> = {}
  for (const part of inner.split(',')) {
    const pair = /^\s*([A-Za-z_][A-Za-z0-9_-]*)\s*:\s*(.*?)\s*$/.exec(part)
    if (pair === null) continue
    fields[pair[1] ?? ''] = unquote(pair[2] ?? '')
  }
  const id = fields['id'] ?? ''
  if (id === '') return undefined
  const role = fields['role'] ?? ''
  return role === '' ? { id } : { id, role }
}

function unquote(text: string): string {
  const quoted = /^(['"])([\s\S]*)\1$/.exec(text)
  return quoted === null ? text : (quoted[2] ?? '')
}
