/**
 * The memory tree on disk, and the three reads the bot needs from it.
 *
 * Layout and semantics are `docs/memory-and-dreaming.md` §2 and §4.7: L1 is the
 * index (`MEMORY.md`), L2 is one file per topic, `inbox/` is where a thought
 * lands before anyone decides it is durable. There is no database and no vector
 * store on purpose — the whole retrieval surface is a directory of markdown, so
 * a person can read, edit, diff and revert the bot's memory with tools they
 * already have. See §9 for why retrieval does not use embeddings.
 *
 * Three rules shape the code below more than anything else:
 *
 * - **Injection is an index, not a body.** {@link MemoryStore.index} returns
 *   topic names and nothing else. It is evaluated on every model step (§7 G3),
 *   so a topic's text in it would be paid for on every request.
 * - **Superseded is not deleted.** {@link MemoryStore.recall} and
 *   {@link MemoryStore.hint} skip `superseded`/`archived` by default; the files
 *   stay for the audit trail (§6: no physical deletion).
 * - **One hit may carry the text.** A single match is unambiguous, so recall can
 *   hand over the body; two matches are a ranking question the model must
 *   answer by reading (§5, §8 invariant 8).
 *
 * @module @super110/memory/store
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseFrontmatter, type Frontmatter, type FrontmatterItem } from './frontmatter.ts'

/**
 * Ceiling on the injected index.
 *
 * Both numbers are the plan's (§8 invariant 1 puts the *file* at 200 lines /
 * 25 KB; the injected slice is far smaller because it is paid for on every
 * step). They are constants rather than config: a deployment that raises them
 * has not found a deployment difference, it has broken the budget.
 */
const INDEX_MAX_LINES = 20
const INDEX_MAX_CHARS = 600
/** First line of the index, so the list has a verb and a tool name. */
const INDEX_HEADER = '长期记忆（要细节用 super110_recall 查）：'

/** How many hits a recall answers with, and how many names a hint lists. */
const RECALL_TOP = 3
const HINT_MAX_TOPICS = 3

/** A gist is a one-glance reminder, not a summary: one line, this long. */
const GIST_MAX_CHARS = 58

/** Statuses that stay on disk but out of every read (§6, §8 invariant 7). */
const HIDDEN_STATUSES = ['superseded', 'archived']

/** One evidence reference, as recall reports it. */
export interface RecallEvidence {
  readonly id: string
  readonly role?: string
}

/** What a recall returns: enough to decide whether to read the file. */
export interface RecallHit {
  /** The topic's name, the same string the index lists. */
  readonly topic: string
  /** First line of the body, trimmed to a glance. */
  readonly gist: string
  /** Absolute path of the file, so the model can open it. */
  readonly path: string
  /** `active` | `provisional` | `superseded` | `archived` | empty when unstated. */
  readonly status: string
  /** Last date this topic was confirmed by evidence, as written. */
  readonly last_seen: string
  /** `thread` | `platform` | `global`. */
  readonly scope: string
  /** Where the claim came from, so a tense question can go back to the record. */
  readonly evidence: readonly RecallEvidence[]
  /** Present only when the query matched exactly one `active` topic (§8/8). */
  readonly body?: string
}

/** One topic as a writer hands it over. */
export interface TopicDraft {
  /** The topic name — the same string the index lists. */
  readonly topic: string
  /** The instruction itself. One line is normal; more is allowed. */
  readonly body: string
  /** `thread` | `platform` | `global`. */
  readonly scope: string
  /** The conversation this belongs to, when the scope is `thread`. */
  readonly thread?: string
  /** Ids of the events that support it. */
  readonly evidence: readonly FrontmatterItem[]
  /** Local date the supporting evidence ends at (`YYYY-MM-DD`). */
  readonly lastSeen: string
}

/** What one write did, so a caller can report it instead of guessing. */
export type WriteResult =
  | { readonly ok: true; readonly path: string; readonly created: boolean }
  /** `unnamed`: nothing to file it under. `tombstoned`: the owner asked to forget it. */
  | { readonly ok: false; readonly reason: 'unnamed' | 'tombstoned' | 'missing' }

export interface MemoryStoreOptions {
  /** Root of the tree: the directory that holds `MEMORY.md` and `topics/`. */
  readonly root: string
  /** Injected in tests; decides which day file today's inbox line lands in. */
  readonly now?: () => Date
}

/** One parsed topic file. */
interface Topic {
  readonly file: string
  readonly topic: string
  readonly status: string
  readonly scope: string
  readonly thread: string | undefined
  readonly lastSeen: string
  readonly body: string
  readonly evidence: readonly FrontmatterItem[]
}

/**
 * A directory of markdown, read and written synchronously.
 *
 * Synchronous on purpose: every call here sits between an inbound message and a
 * model request, the tree is tens of kilobytes, and an async read would buy
 * nothing but an `await` through the prompt-assembly path.
 */
export class MemoryStore {
  readonly root: string
  private readonly now: () => Date

  constructor(options: MemoryStoreOptions) {
    this.root = options.root
    this.now = options.now ?? (() => new Date())
    for (const name of ['topics', 'skills', 'inbox']) {
      mkdirSync(join(this.root, name), { recursive: true })
    }
  }

  /**
   * The index to put in the prompt: one line per topic, no path, no body.
   *
   * @returns the injection text, or an empty string when there is no index yet
   *   (an empty section is worse than no section: it says "I have memories and
   *   none apply").
   */
  index(): string {
    let raw: string
    try {
      raw = readFileSync(join(this.root, 'MEMORY.md'), 'utf8')
    } catch {
      return ''
    }
    const lines: string[] = []
    for (const line of raw.replace(/\r\n/g, '\n').split('\n')) {
      // An index entry is a list item; headings and prose above it are for the
      // person editing the file, not for the prompt.
      const entry = /^\s*[-*]\s+(.+)$/.exec(line)
      if (entry === null) continue
      const name = entryName(entry[1] ?? '')
      if (name === '') continue
      if (lines.length + 2 > INDEX_MAX_LINES) break
      const candidate = [INDEX_HEADER, ...lines, '- ' + name].join('\n')
      if (candidate.length > INDEX_MAX_CHARS) break
      lines.push('- ' + name)
    }
    return lines.length === 0 ? '' : [INDEX_HEADER, ...lines].join('\n')
  }

  /**
   * Rank the topics a query is about, and return metadata only.
   *
   * @param query - what the model is trying to remember, in its own words.
   * @param thread - the conversation asking. Thread-scoped memories of *other*
   *   conversations are left out: one resident session serves every group, and
   *   a rule learned in one group must not surface as if it were this one's
   *   (§4.6 「跨作用域引用内容默认禁止」).
   * @returns up to {@link RECALL_TOP} hits, best first.
   */
  recall(query: string, thread?: string): RecallHit[] {
    const tokens = tokenize(query)
    if (tokens.length === 0) return []
    const scored: { topic: Topic; score: number }[] = []
    for (const topic of this.topics()) {
      if (HIDDEN_STATUSES.includes(topic.status)) continue
      if (thread !== undefined && topic.scope === 'thread' && !sameThread(topic.thread ?? '', thread)) continue
      const name = topic.topic.toLowerCase()
      const hay = name + '\n' + topic.body.toLowerCase()
      let score = 0
      for (const token of tokens) {
        if (hay.includes(token)) score += 1
        // A name hit is aboutness; a body hit may be a passing mention.
        if (name.includes(token)) score += 2
      }
      if (thread !== undefined && sameThread(topic.thread ?? '', thread)) score += 2
      if (score === 0) continue
      scored.push({ topic, score })
    }
    scored.sort((left, right) => {
      if (right.score !== left.score) return right.score - left.score
      // Newest first, then path: a tie must break the same way on every call.
      const byDate = right.topic.lastSeen.localeCompare(left.topic.lastSeen)
      if (byDate !== 0) return byDate
      return left.topic.file < right.topic.file ? -1 : 1
    })
    const hits = scored.slice(0, RECALL_TOP)
    // §8/8: the body rides along only when there is exactly one active answer.
    const single = hits.length === 1 && hits[0]?.topic.status === 'active' ? hits[0] : undefined
    return hits.map(({ topic }) => this.hit(topic, topic === single?.topic ? topic.body.trim() : undefined))
  }

  /**
   * The one-line pointer for a conversation that already has memories.
   *
   * Pushed on every inbound message, so it is a pointer and never content: the
   * model reads the topic only if this thread's own history says it matters.
   *
   * @param threadKey - the asking conversation, as `threadKey` or `threadLabel`.
   * @returns the hint line, or an empty string when this thread has no memory.
   */
  hint(threadKey: string): string {
    const key = threadKey.trim()
    if (key === '') return ''
    const found = this.topics().filter(
      (topic) => !HIDDEN_STATUSES.includes(topic.status) && sameThread(topic.thread ?? '', key),
    )
    if (found.length === 0) return ''
    const names = found.slice(0, HINT_MAX_TOPICS).map((topic) => topic.topic)
    const more = found.length > names.length ? '…' : ''
    return '<memory hint>这个话题有 ' + found.length + ' 条记忆：' + names.join('、') + more + '</memory>'
  }

  /**
   * Append one line to today's inbox file.
   *
   * The inbox is L0's extension (§3 path A): the model writes without deciding
   * anything, the dreaming pass decides later. It therefore never fails loudly
   * — a full disk must not break a reply mid-turn — but the write is real, and
   * the timestamp is taken here so a dreaming pass never has to guess when a
   * thought happened.
   *
   * @param line - one thought. Newlines are folded; empty input is dropped.
   */
  appendInbox(line: string): void {
    const text = line.replace(/[\r\n]+/g, ' ').trim()
    if (text === '') return
    const at = this.now()
    const file = join(this.root, 'inbox', dayFile(at) + '.jsonl')
    appendFileSync(file, JSON.stringify({ at: at.toISOString(), text }) + '\n', 'utf8')
  }

  /**
   * Write one topic, creating its file or replacing what it said.
   *
   * "Superseded is not deleted" applies to the *old* file, not to this one: a
   * topic that changed its mind is rewritten in place, because two files with
   * the same name are two answers to one question. The previous text is not lost
   * — the dream that rewrote it recorded why in its changelog.
   *
   * @param draft - the topic as the writer understands it.
   * @returns where it landed, and whether it was new.
   */
  write(draft: TopicDraft): WriteResult {
    const topic = draft.topic.trim()
    if (topic === '') return { ok: false, reason: 'unnamed' }
    // The owner's forget-list wins over anything a model decided overnight.
    if (this.isTombstoned(topic)) return { ok: false, reason: 'tombstoned' }

    const file = slug(topic) + '.md'
    const path = join(this.root, 'topics', file)
    const created = !existsSync(path)
    const lines = [
      '---',
      'topic: ' + topic,
      'status: active',
      'scope: ' + (draft.scope.trim() === '' ? 'thread' : draft.scope.trim()),
      ...(draft.thread === undefined || draft.thread.trim() === '' ? [] : ['thread: ' + draft.thread.trim()]),
      'last_seen: ' + draft.lastSeen,
      ...(draft.evidence.length === 0
        ? []
        : ['evidence:', ...draft.evidence.map((item) =>
            '  - {' + 'id: ' + item.id + (item.role === undefined ? '' : ', role: ' + item.role) + '}',
          )]),
      '---',
      '',
      draft.body.trim(),
      '',
    ]
    mkdirSync(join(this.root, 'topics'), { recursive: true })
    writeFileSync(path, lines.join('\n'), 'utf8')
    this.indexAdd(topic, file)
    return { ok: true, path, created }
  }

  /**
   * Retire a topic without deleting its file.
   *
   * §6: memory is never physically deleted. A retired topic keeps its text for
   * the audit trail and drops out of every read, which is what makes "I told you
   * to forget that" recoverable when the owner changes their mind.
   *
   * @param file - the topic's file name, as {@link recall} reports it.
   * @param reason - one line saying why, written into the file.
   * @returns whether a live topic was retired.
   */
  retire(file: string, reason: string): WriteResult {
    const path = join(this.root, 'topics', file)
    if (!existsSync(path)) return { ok: false, reason: 'missing' }
    const raw = readFileSync(path, 'utf8')
    const { meta, body } = parseFrontmatter(raw)
    const topic = scalar(meta, 'topic') === '' ? file.replace(/\.md$/, '') : scalar(meta, 'topic')
    const lines = [
      '---',
      'topic: ' + topic,
      'status: superseded',
      'superseded_reason: ' + reason.replace(/[\r\n]+/g, ' ').trim(),
      ...(scalar(meta, 'scope') === '' ? [] : ['scope: ' + scalar(meta, 'scope')]),
      ...(scalar(meta, 'thread') === '' ? [] : ['thread: ' + scalar(meta, 'thread')]),
      ...(scalar(meta, 'last_seen') === '' ? [] : ['last_seen: ' + scalar(meta, 'last_seen')]),
      ...(list(meta, 'evidence').length === 0
        ? []
        : ['evidence:', ...list(meta, 'evidence').map((item) =>
            '  - {' + 'id: ' + item.id + (item.role === undefined ? '' : ', role: ' + item.role) + '}',
          )]),
      '---',
      body.trimEnd(),
      '',
    ]
    writeFileSync(path, lines.join('\n'), 'utf8')
    this.indexRemove(topic)
    return { ok: true, path, created: false }
  }

  /** The forget-list, as written by whoever may edit it. */
  tombstones(): string {
    try {
      return readFileSync(join(this.root, 'tombstones.md'), 'utf8')
    } catch {
      return ''
    }
  }

  /**
   * Whether the forget-list names this topic.
   *
   * Matched on the whole name, not on words inside it: a tombstone reading
   * 「回复格式」 must not block 「GitHub 的回复格式」, because they are different
   * rules and only one of them was asked to be forgotten.
   *
   * @param topic - the topic name.
   * @returns whether it is on the list.
   */
  isTombstoned(topic: string): boolean {
    const wanted = topic.trim().toLowerCase()
    if (wanted === '') return false
    for (const line of this.tombstones().split('\n')) {
      const entry = line.replace(/^\s*[-*]\s*/, '').trim().toLowerCase()
      if (entry !== '' && entry === wanted) return true
    }
    return false
  }

  /** Every topic file, sorted by path so a tie in score breaks the same way twice. */
  private topics(): Topic[] {
    let files: string[]
    try {
      files = readdirSync(join(this.root, 'topics'))
    } catch {
      return []
    }
    const topics: Topic[] = []
    for (const file of files.filter((name) => name.endsWith('.md')).sort()) {
      let raw: string
      try {
        raw = readFileSync(join(this.root, 'topics', file), 'utf8')
      } catch {
        continue
      }
      const { meta, body } = parseFrontmatter(raw)
      topics.push({
        file,
        topic: scalar(meta, 'topic') === '' ? file.replace(/\.md$/, '') : scalar(meta, 'topic'),
        status: scalar(meta, 'status'),
        scope: scalar(meta, 'scope') === '' ? 'thread' : scalar(meta, 'scope'),
        thread: scalar(meta, 'thread') === '' ? undefined : scalar(meta, 'thread'),
        lastSeen: scalar(meta, 'last_seen'),
        body,
        evidence: list(meta, 'evidence'),
      })
    }
    return topics
  }

  /**
   * Add one line to the injected index.
   *
   * The index is what actually reaches the prompt, so a topic written without a
   * line here is a memory the bot owns but never thinks to look at — written,
   * and effectively forgotten.
   */
  private indexAdd(topic: string, file: string): void {
    const path = join(this.root, 'MEMORY.md')
    const existing = existsSync(path) ? readFileSync(path, 'utf8') : ''
    if (existing.includes('topics/' + file)) return
    const head = existing.trim() === '' ? INDEX_HEADER + '\n' : existing.replace(/\r\n/g, '\n').trimEnd() + '\n'
    writeFileSync(path, head + '- ' + topic + ' → topics/' + file + '\n', 'utf8')
  }

  /** Take one topic out of the index, leaving the retired file on disk. */
  private indexRemove(topic: string): void {
    const path = join(this.root, 'MEMORY.md')
    if (!existsSync(path)) return
    const lines = readFileSync(path, 'utf8').replace(/\r\n/g, '\n').split('\n')
    // `entryName` keeps the list marker (the index injection strips it at the
    // call site), so it is stripped here before the comparison.
    const kept = lines.filter(
      (line) => !/^\s*[-*]\s+/.test(line) || entryName(line).replace(/^[-*]\s+/, '').trim() !== topic,
    )
    if (kept.length !== lines.length) writeFileSync(path, kept.join('\n'), 'utf8')
  }

  private hit(topic: Topic, body: string | undefined): RecallHit {
    return {
      topic: topic.topic,
      gist: gistOf(topic.body),
      path: join(this.root, 'topics', topic.file),
      status: topic.status,
      last_seen: topic.lastSeen,
      scope: topic.scope,
      evidence: topic.evidence.map((item) =>
        item.role === undefined ? { id: item.id } : { id: item.id, role: item.role },
      ),
      ...(body === undefined ? {} : { body }),
    }
  }
}

/** A file name for a topic: readable, and legal on every platform. */
function slug(topic: string): string {
  const cleaned = topic
    .trim()
    .toLowerCase()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned === '' ? 'topic' : cleaned.slice(0, 60)
}

/** An index line is `- 主题 → topics/slug.md`; only the name is injected. */
function entryName(line: string): string {
  const linked = line.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
  const [name] = linked.split('→')
  return (name ?? '').replace(/[*_`]/g, '').trim()
}

/** A scalar field, or empty when the writer used a list there. */
function scalar(meta: Frontmatter, key: string): string {
  const value = meta[key]
  return typeof value === 'string' ? value.trim() : ''
}

/** A list field, or empty when the writer used a scalar there. */
function list(meta: Frontmatter, key: string): readonly FrontmatterItem[] {
  const value = meta[key]
  return Array.isArray(value) ? value : []
}

/** The first meaningful line of a body, without markdown noise. */
function gistOf(body: string): string {
  for (const line of body.split('\n')) {
    const text = line.trim()
    if (text === '' || text.startsWith('#')) continue
    const plain = text
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/[*_`>]/g, '')
      .trim()
    if (plain === '') continue
    return plain.length > GIST_MAX_CHARS ? plain.slice(0, GIST_MAX_CHARS) + '…' : plain
  }
  return ''
}

/**
 * Split a query into comparable words.
 *
 * Whitespace and CJK punctuation are the separators writers actually use.
 * Single characters are dropped —「的」「是」match every file — but a query made
 * only of one character is kept whole, because matching nothing is worse.
 */
function tokenize(query: string): string[] {
  const words = query
    .toLowerCase()
    .split(/[\s,，、。;；:：/|()（）{}"'“”‘’]+/)
    .filter((word) => word.length > 1)
  if (words.length > 0) return words
  const whole = query.trim().toLowerCase()
  return whole === '' ? [] : [whole]
}

/**
 * Whether two thread addresses name the same conversation.
 *
 * The core writes a thread as `source/instance/channel:channelId` while the
 * plan's examples write it with colons (§4.7), and a memory file may carry
 * either. Only the first three joints are treated as separators: a channel id
 * can itself contain a slash (a GitHub repository) or a colon.
 */
function sameThread(left: string, right: string): boolean {
  if (left === '' || right === '') return false
  return left === right || jointKey(left) === jointKey(right)
}

function jointKey(value: string): string {
  let out = ''
  let joints = 0
  for (const char of value.trim().toLowerCase()) {
    if ((char === '/' || char === ':') && joints < 3) {
      out += '|'
      joints += 1
      continue
    }
    out += char
  }
  return out
}

/** `YYYY-MM-DD` in the operator's own day, because "today" means their day. */
function dayFile(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return date.getFullYear() + '-' + month + '-' + day
}
