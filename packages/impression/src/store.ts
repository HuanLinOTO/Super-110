/**
 * One file per person, and the three reads a conversation needs from it.
 *
 * The memory tree next door answers "what is true about this situation"; this
 * one answers "who am I talking to". The two are different shapes of the same
 * idea and are kept apart on purpose: a rule is scoped to a conversation and
 * expires when the situation changes, a person is the same person in every
 * room and keeps changing. Merging them would make one index carry two
 * lifetimes.
 *
 * What lands here is what a night observed — who they are, what they have been
 * doing, how they talk, what sets them off — never a conclusion the model
 * invented. Every file carries the event ids it was built from, so "why do you
 * think that" is answered by reading the transcript rather than by trusting the
 * file.
 *
 * Superseded is not deleted, same as the memory tree: a file that was rewritten
 * keeps its text, drops out of every read, and can be read back when somebody
 * asks what the bot used to think.
 *
 * @module @super110/impression/store
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseFrontmatter, type Frontmatter, type FrontmatterItem } from '@super110/memory'

/** One line is one observation; longer than this is a paragraph wearing a bullet. */
const TRAIT_MAX_CHARS = 200

/** How many lines one file may carry before the night has written an essay. */
const TRAITS_MAX = 30

/** Statuses that stay on disk but out of every answer. */
const HIDDEN_STATUSES = ['superseded', 'archived']

/** One observation, as a reader gets it. */
export interface ImpressionHit {
  /** `source:uid`, the stable id the file is filed under. */
  readonly person: string
  /** Display name as last seen, for matching and for the model to recognise. */
  readonly name: string
  /** `platform` (shared across a platform) or `thread` (one conversation only). */
  readonly scope: string
  /** Present only for `scope: thread`. */
  readonly thread?: string
  /** Local date this file was last rewritten. */
  readonly updated: string
  /** `active` or `superseded`. */
  readonly status: string
  /** The observations themselves, in the order they were written. */
  readonly traits: readonly string[]
  /** Recorded events this file was built from. */
  readonly evidence: readonly FrontmatterItem[]
  /** Absolute path, so a reader can open the file it was told about. */
  readonly path: string
}

/** One person as a writer hands them over. */
export interface ImpressionDraft {
  readonly person: string
  readonly name: string
  /** `platform` | `thread`; empty means `platform`. */
  readonly scope?: string
  readonly thread?: string
  readonly traits: readonly string[]
  readonly evidence: readonly FrontmatterItem[]
  /** Local date the observations end at (`YYYY-MM-DD`). */
  readonly updated: string
}

/** What one write did, so a caller reports it instead of guessing. */
export type ImpressionWriteResult =
  | { readonly ok: true; readonly path: string; readonly created: boolean }
  /** `unnamed`: no person to file under. `empty`: nothing worth keeping. `tombstoned`: the owner asked to forget them. */
  | { readonly ok: false; readonly reason: 'unnamed' | 'empty' | 'tombstoned' | 'missing' }

export interface ImpressionStoreOptions {
  /**
   * The `people/` directory, or a function returning it.
   *
   * A function because the memory tree may publish its own root during a later
   * `apply`: asking on every call means the dossiers land beside the tree the
   * deployment actually uses instead of the one this package guessed at mount.
   */
  readonly root: string | (() => string)
  /** The owner's forget-list, borrowed from the memory tree so there is one list. */
  readonly isTombstoned?: (name: string) => boolean
}

/**
 * The people directory, read and written synchronously.
 *
 * Synchronous for the same reason the memory store is: every call sits between
 * a message and a model request, the whole directory is a few dozen small
 * files, and an `await` here would buy nothing but a state machine.
 */
export class ImpressionStore {
  private readonly dirOf: () => string
  private readonly isTombstoned: (name: string) => boolean

  constructor(options: ImpressionStoreOptions) {
    this.dirOf = typeof options.root === 'function' ? options.root : () => options.root as string
    this.isTombstoned = options.isTombstoned ?? (() => false)
  }

  /** Where the dossiers live, as of this call. */
  get root(): string {
    return this.dirOf()
  }

  /**
   * Who a query is about.
   *
   * `who` may be the full `source:uid`, the bare uid, or a display name: the
   * model reads all three out of a transcript and should not have to know which
   * one the file is keyed on. A thread-scoped file only answers a caller that
   * says which conversation it is in.
   *
   * @param who - what the caller knows about the person.
   * @param thread - the conversation asking, as `threadKey` or a full address.
   * @returns every matching file, exact matches first.
   */
  query(who: string, thread?: string): ImpressionHit[] {
    const wanted = who.trim().toLowerCase()
    if (wanted === '') return []
    const matched: { hit: ImpressionHit; rank: number }[] = []
    for (const hit of this.people()) {
      if (hit.scope === 'thread' && !sameThread(hit.thread ?? '', thread ?? '')) continue
      const rank = rankOf(hit, wanted)
      if (rank === 0) continue
      matched.push({ hit, rank })
    }
    matched.sort((left, right) => {
      if (right.rank !== left.rank) return right.rank - left.rank
      return right.hit.updated.localeCompare(left.hit.updated)
    })
    return matched.map((entry) => entry.hit)
  }

  /** Every live file, for a debug view or a test. */
  all(): readonly ImpressionHit[] {
    return this.people()
  }

  /**
   * Write one person, creating the file or replacing what it said.
   *
   * Replacing rather than appending is the whole design: a dossier that only
   * grows turns one wrong night into a permanent belief.
   *
   * @param draft - the person as the writer understands them.
   * @returns where it landed, and whether it was new.
   */
  write(draft: ImpressionDraft): ImpressionWriteResult {
    const person = draft.person.trim()
    if (person === '') return { ok: false, reason: 'unnamed' }
    const traits = normaliseTraits(draft.traits)
    if (traits.length === 0) return { ok: false, reason: 'empty' }
    // The owner's forget-list wins over anything a model decided overnight.
    if (this.isTombstoned(person)) return { ok: false, reason: 'tombstoned' }

    const path = join(this.root, slugOf(person) + '.md')
    const created = !existsSync(path)
    const scope = draft.scope === 'thread' ? 'thread' : 'platform'
    const lines = [
      '---',
      'person: ' + person,
      'name: ' + draft.name.trim(),
      'scope: ' + scope,
      ...(scope === 'thread' && draft.thread !== undefined && draft.thread.trim() !== ''
        ? ['thread: ' + draft.thread.trim()]
        : []),
      'status: active',
      'updated: ' + draft.updated,
      ...(draft.evidence.length === 0
        ? []
        : ['evidence:', ...draft.evidence.map((item) =>
            '  - {' + 'id: ' + item.id + (item.role === undefined ? '' : ', role: ' + item.role) + '}',
          )]),
      '---',
      '',
      ...traits.map((trait) => '- ' + trait),
      '',
    ]
    mkdirSync(this.root, { recursive: true })
    writeFileSync(path, lines.join('\n'), 'utf8')
    return { ok: true, path, created }
  }

  /**
   * Retire a person without deleting the file.
   *
   * Same rule as the memory tree: nothing is physically deleted, so a night
   * that got somebody wrong can be undone by editing one frontmatter field.
   *
   * @param person - the `source:uid` the file is keyed on.
   * @param reason - one line saying why, written into the file.
   * @returns whether a live file was retired.
   */
  retire(person: string, reason: string): ImpressionWriteResult {
    const file = slugOf(person.trim()) + '.md'
    const path = join(this.root, file)
    if (!existsSync(path)) return { ok: false, reason: 'missing' }
    const { meta, body } = parseFrontmatter(readFileSync(path, 'utf8'))
    const lines = [
      '---',
      'person: ' + (scalar(meta, 'person') === '' ? person : scalar(meta, 'person')),
      ...(scalar(meta, 'name') === '' ? [] : ['name: ' + scalar(meta, 'name')]),
      'scope: ' + (scalar(meta, 'scope') === '' ? 'platform' : scalar(meta, 'scope')),
      ...(scalar(meta, 'thread') === '' ? [] : ['thread: ' + scalar(meta, 'thread')]),
      'status: superseded',
      'superseded_reason: ' + reason.replace(/[\r\n]+/g, ' ').trim(),
      ...(scalar(meta, 'updated') === '' ? [] : ['updated: ' + scalar(meta, 'updated')]),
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
    return { ok: true, path, created: false }
  }

  /** Every file on disk, sorted by name so two calls agree on order. */
  private people(): ImpressionHit[] {
    let files: string[]
    try {
      files = readdirSync(this.root)
    } catch {
      return []
    }
    const hits: ImpressionHit[] = []
    for (const file of files.filter((name) => name.endsWith('.md')).sort()) {
      let raw: string
      try {
        raw = readFileSync(join(this.root, file), 'utf8')
      } catch {
        continue
      }
      const { meta, body } = parseFrontmatter(raw)
      const status = scalar(meta, 'status') === '' ? 'active' : scalar(meta, 'status')
      if (HIDDEN_STATUSES.includes(status)) continue
      const thread = scalar(meta, 'thread')
      hits.push({
        person: scalar(meta, 'person') === '' ? file.replace(/\.md$/, '') : scalar(meta, 'person'),
        name: scalar(meta, 'name'),
        scope: scalar(meta, 'scope') === '' ? 'platform' : scalar(meta, 'scope'),
        ...(thread === '' ? {} : { thread }),
        updated: scalar(meta, 'updated'),
        status,
        traits: traitsOf(body),
        evidence: list(meta, 'evidence'),
        path: join(this.root, file),
      })
    }
    return hits
  }
}

/**
 * How well one file answers `who`: 3 exact id, 2 same uid, 1 name match.
 *
 * Rank rather than a filter because an exact id must outrank a name another
 * person also carries — two people called 小明 are a real thing, and answering
 * with the wrong one is worse than answering with both.
 */
function rankOf(hit: ImpressionHit, wanted: string): number {
  const person = hit.person.trim().toLowerCase()
  if (person === wanted) return 3
  const cut = person.lastIndexOf(':')
  if (cut >= 0 && person.slice(cut + 1) === wanted) return 2
  const name = hit.name.trim().toLowerCase()
  if (name === wanted) return 2
  if (name !== '' && (name.includes(wanted) || wanted.includes(name))) return 1
  return 0
}

/** Bullet lines under the frontmatter, in order. */
function traitsOf(body: string): string[] {
  const traits: string[] = []
  for (const line of body.replace(/\r\n/g, '\n').split('\n')) {
    const bullet = /^\s*[-*]\s+(.+)$/.exec(line)
    if (bullet === null) continue
    const text = (bullet[1] ?? '').trim()
    if (text === '') continue
    traits.push(text)
    if (traits.length >= TRAITS_MAX) break
  }
  return traits
}

/**
 * Clean what a night wrote before it reaches the disk.
 *
 * One line per observation, no empty bullets, no essays: a dossier that grows
 * paragraphs stops being a dossier and becomes a transcript nobody re-reads.
 */
function normaliseTraits(traits: readonly string[]): string[] {
  const out: string[] = []
  for (const trait of traits) {
    const text = trait.replace(/\s+/g, ' ').trim().replace(/^[-*]\s+/, '')
    if (text === '') continue
    out.push([...text].length <= TRAIT_MAX_CHARS ? text : [...text].slice(0, TRAIT_MAX_CHARS).join('') + '…')
    if (out.length >= TRAITS_MAX) break
  }
  return out
}

/** A file name for a person: readable, legal everywhere, and stable. */
function slugOf(person: string): string {
  const cleaned = person
    .trim()
    .toLowerCase()
    .replace(/[\\/:*?"<>|\s]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned === '' ? 'person' : cleaned.slice(0, 60)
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

/**
 * Whether two thread addresses name the same conversation.
 *
 * The core writes `source/instance/channel:channelId`; a file may carry either
 * spelling. Only the first three joints are separators, because a channel id can
 * itself contain a slash (a GitHub repository) or a colon.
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
