/**
 * One file per person: `{platform}:{user_id}` → one impression.
 *
 * The memory tree next door answers "what is true about this situation"; this
 * one answers "who am I talking to". The split that matters is the shape: a
 * person is one row, not a growing list of observations. A dossier that only
 * accumulates turns three unlucky nights into a permanent belief, and a list of
 * bullet points is not an impression — it is a log. So the value is one
 * paragraph, rewritten whole every time, sitting beside the event ids it was
 * built from.
 *
 * Nothing in the live conversation writes here: the model may *ask*
 * ({@link ImpressionStore.query}) and a night may *decide* (the dream task). The
 * noise a file was built from stays readable, so "why do you think that" is
 * answered by reading the transcript rather than by trusting the file.
 *
 * Superseded is not deleted, same as the memory tree: a file that was retired
 * keeps its text, drops out of every read, and can be read back when somebody
 * asks what the bot used to think.
 *
 * @module @super110/impression/store
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { parseFrontmatter, type Frontmatter, type FrontmatterItem } from '@super110/memory'

/** One impression, capped so one night cannot write a chapter. */
const IMPRESSION_MAX_CHARS = 1200

/** Statuses that stay on disk but out of every answer. */
const HIDDEN_STATUSES = ['superseded', 'archived']

/** One person, as a reader gets them. */
export interface ImpressionHit {
  /** `platform:user_id`, the key the file is filed under. */
  readonly person: string
  /** Display name as last seen, for matching and for the model to recognise. */
  readonly name: string
  /** Local date this file was last rewritten. */
  readonly updated: string
  /** `active` or `superseded`. */
  readonly status: string
  /** The impression: one paragraph, the whole of what is believed about them. */
  readonly impression: string
  /** Recorded events this file was built from. */
  readonly evidence: readonly FrontmatterItem[]
  /** Absolute path, so a reader can open the file it was told about. */
  readonly path: string
}

/** One person as a writer hands them over. */
export interface ImpressionDraft {
  /** `platform:user_id`. */
  readonly person: string
  readonly name: string
  /** The impression itself, replacing whatever the file said before. */
  readonly impression: string
  readonly evidence: readonly FrontmatterItem[]
  /** Local date the evidence ends at (`YYYY-MM-DD`). */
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
   * `who` may be the full `platform:user_id`, the bare uid, or a display name:
   * the model reads all three out of a transcript and should not have to know
   * which one the file is keyed on.
   *
   * @param who - what the caller knows about the person.
   * @returns every matching file, exact matches first.
   */
  query(who: string): ImpressionHit[] {
    const wanted = who.trim().toLowerCase()
    if (wanted === '') return []
    const matched: { hit: ImpressionHit; rank: number }[] = []
    for (const hit of this.people()) {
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

  /** Every live file, for the debug view or a test. */
  all(): readonly ImpressionHit[] {
    return this.people()
  }

  /**
   * Write one person, creating the file or replacing what it said.
   *
   * Replacing rather than appending is the whole design: an impression that
   * only grows is a log, and a log of somebody is a file nobody reads twice.
   *
   * @param draft - the person as the writer understands them.
   * @returns where it landed, and whether it was new.
   */
  write(draft: ImpressionDraft): ImpressionWriteResult {
    const person = draft.person.trim()
    if (person === '') return { ok: false, reason: 'unnamed' }
    const impression = normaliseImpression(draft.impression)
    if (impression === '') return { ok: false, reason: 'empty' }
    // The owner's forget-list wins over anything a model decided overnight.
    if (this.isTombstoned(person)) return { ok: false, reason: 'tombstoned' }

    const path = join(this.root, slugOf(person) + '.md')
    const created = !existsSync(path)
    const lines = [
      '---',
      'person: ' + person,
      'name: ' + draft.name.trim(),
      'status: active',
      'updated: ' + draft.updated,
      ...(draft.evidence.length === 0
        ? []
        : ['evidence:', ...draft.evidence.map((item) =>
            '  - {' + 'id: ' + item.id + (item.role === undefined ? '' : ', role: ' + item.role) + '}',
          )]),
      '---',
      '',
      impression,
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
   * @param person - the `platform:user_id` the file is keyed on.
   * @param reason - one line saying why, written into the file.
   * @returns whether a live file was retired.
   */
  retire(person: string, reason: string): ImpressionWriteResult {
    const path = join(this.root, slugOf(person.trim()) + '.md')
    if (!existsSync(path)) return { ok: false, reason: 'missing' }
    const { meta, body } = parseFrontmatter(readFileSync(path, 'utf8'))
    const lines = [
      '---',
      'person: ' + (scalar(meta, 'person') === '' ? person : scalar(meta, 'person')),
      ...(scalar(meta, 'name') === '' ? [] : ['name: ' + scalar(meta, 'name')]),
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
      hits.push({
        person: scalar(meta, 'person') === '' ? file.replace(/\.md$/, '') : scalar(meta, 'person'),
        name: scalar(meta, 'name'),
        updated: scalar(meta, 'updated'),
        status,
        impression: impressionOf(body),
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

/**
 * The impression in a file.
 *
 * One paragraph is the shape. Files written before the store settled on that
 * shape are bullet lists, and they are read as one run-on sentence rather than
 * shown as a plan: an old file is a file a night has not rewritten yet, not a
 * second format to support.
 */
function impressionOf(body: string): string {
  const lines = body
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
  if (lines.length === 0) return ''
  if (lines.every((line) => /^[-*]\s+/.test(line))) {
    return lines.map((line) => line.replace(/^[-*]\s+/, '')).join('；')
  }
  return lines.join('\n')
}

/**
 * Clean what a night wrote before it reaches the disk.
 *
 * Whitespace inside a line is collapsed, blank lines are kept, and the whole
 * thing is capped: the model is told a paragraph, and a night that ignored that
 * should not be able to push a card off the page.
 */
function normaliseImpression(impression: string): string {
  const paragraphs = impression
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+/g, ' ').trim())
    .filter((line) => line !== '')
  const text = paragraphs.join('\n').trim()
  const chars = [...text]
  return chars.length <= IMPRESSION_MAX_CHARS ? text : chars.slice(0, IMPRESSION_MAX_CHARS).join('') + '…'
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