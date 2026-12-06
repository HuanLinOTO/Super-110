/**
 * What a dream changed, and how it changed it.
 *
 * A dream used to stop at proposals: it wrote `candidates.md` and nothing
 * consumed it, so the bot read its own history every night, thought carefully,
 * and remembered none of it. The proposals are now the change set itself —
 * three operations, the same three any memory system needs: write, rewrite,
 * retire.
 *
 * The model still does the judging, because "is this a rule or a coincidence"
 * is the part a newer model does better than a newer if-statement. What moved
 * into code is everything after the judgement: parsing, the forget-list, the
 * index, and the record of what was done.
 *
 * @module @super110/dreaming/apply
 */

import type { FrontmatterItem, MemoryStore } from '@super110/memory'

/** One change a dream asked for. */
export interface DreamChange {
  readonly action: 'add' | 'update' | 'delete'
  readonly topic: string
  readonly scope: string
  readonly thread?: string
  /** Display name, when the change is about a person rather than a topic. */
  readonly name?: string
  readonly evidence: readonly FrontmatterItem[]
  /** One line saying why, copied into the changelog. */
  readonly reason: string
  /** The instruction itself. Required for add/update, ignored for delete. */
  readonly body: string
}

/** What happened to one change. */
export interface AppliedChange {
  readonly action: DreamChange['action']
  readonly topic: string
  readonly ok: boolean
  /** Where it landed, or why it did not. */
  readonly detail: string
}

/** Field lines a block may carry; anything else non-empty is the body. */
const FIELD = /^\s*(action|topic|scope|thread|name|evidence|原因|reason|file)\s*[:：]\s*(.*)$/u

/**
 * Read a dream's change set.
 *
 * Deliberately forgiving about everything except the two things that decide
 * where a write lands: a block with no `action` or no `topic` is dropped,
 * because guessing either one writes a rule into the wrong file. Everything
 * else — extra prose, changed field order, a block the model titled its own way
 * — is read rather than rejected, since a rejected change is a night's work lost.
 *
 * @param text - the dream's output file.
 * @returns the changes it asked for, in order.
 */
export function parseChanges(text: string): DreamChange[] {
  const changes: DreamChange[] = []
  for (const block of text.split(/^##\s*/mu).slice(1)) {
    const lines = block.replace(/\r\n/g, '\n').split('\n')
    // The heading line itself is prose ("变更 1"), never a field.
    const fields: Record<string, string> = {}
    const body: string[] = []
    for (const line of lines.slice(1)) {
      const field = FIELD.exec(line)
      if (field !== null) {
        fields[field[1] ?? ''] = (field[2] ?? '').trim()
        continue
      }
      if (line.trim() !== '') body.push(line.trim())
    }

    const action = normaliseAction(fields['action'])
    const topic = (fields['topic'] ?? '').trim()
    if (action === undefined || topic === '') continue

    changes.push({
      action,
      topic,
      scope: (fields['scope'] ?? 'thread').trim(),
      ...(fields['name'] === undefined || fields['name'].trim() === ''
        ? {}
        : { name: fields['name'].trim() }),
      ...(fields['thread'] === undefined || fields['thread'].trim() === ''
        ? {}
        : { thread: fields['thread'].trim() }),
      evidence: parseEvidence(fields['evidence'] ?? ''),
      reason: (fields['原因'] ?? fields['reason'] ?? '').trim(),
      body: action === 'delete' ? '' : body.join('\n').trim(),
    })
  }
  return changes
}

/**
 * Carry out a change set.
 *
 * A `delete` retires rather than removes: the file keeps its text and drops out
 * of every read, which is what makes a wrong forgetting recoverable. A write the
 * behaviour refuses — no name, or a topic on the forget-list — is reported, not
 * retried and not silently dropped.
 *
 * @param changes - what the dream asked for.
 * @param options - the store to write through, and the date the evidence ends at.
 * @returns one result per change, in order.
 */
export function applyChanges(
  changes: readonly DreamChange[],
  options: { readonly store: MemoryStore; readonly lastSeen: string },
): AppliedChange[] {
  const { store, lastSeen } = options
  return changes.map((change) => {
    if (change.action === 'delete') {
      const file = findByTopic(store, change.topic)
      if (file === undefined) {
        return { action: change.action, topic: change.topic, ok: false, detail: '没有这个主题' }
      }
      const result = store.retire(file, change.reason === '' ? '做梦判定不再成立' : change.reason)
      return result.ok
        ? { action: change.action, topic: change.topic, ok: true, detail: file }
        : { action: change.action, topic: change.topic, ok: false, detail: result.reason }
    }

    if (change.body === '') {
      return { action: change.action, topic: change.topic, ok: false, detail: '没有正文' }
    }
    const result = store.write({
      topic: change.topic,
      body: change.body,
      scope: change.scope,
      ...(change.thread === undefined ? {} : { thread: change.thread }),
      evidence: change.evidence,
      lastSeen,
    })
    if (!result.ok) return { action: change.action, topic: change.topic, ok: false, detail: result.reason }
    return {
      action: change.action,
      topic: change.topic,
      ok: true,
      detail: result.created ? '新建 ' + result.path : '改写 ' + result.path,
    }
  })
}

/**
 * The changelog one dream leaves behind.
 *
 * Written next to the dream's own output, so "why does the bot believe this"
 * is a question a person answers by opening one file rather than by reading the
 * topic list and guessing.
 *
 * @param date - the dream's local date.
 * @param applied - what the change set did.
 * @returns markdown, or empty when nothing was attempted.
 */
export function renderChangelog(date: string, applied: readonly AppliedChange[]): string {
  if (applied.length === 0) return ''
  const lines = ['# ' + date + ' 的记忆变更', '']
  for (const entry of applied) {
    lines.push('- ' + (entry.ok ? '✓' : '✗') + ' ' + entry.action + ' ' + entry.topic + ' — ' + entry.detail)
  }
  return lines.join('\n') + '\n'
}

/** The file name a topic already lives under, so an update rewrites the same file. */
function findByTopic(store: MemoryStore, topic: string): string | undefined {
  const wanted = topic.trim().toLowerCase()
  for (const hit of store.recall(topic, undefined)) {
    if (hit.topic.trim().toLowerCase() !== wanted) continue
    return hit.path.replace(/\\/g, '/').split('/').pop()
  }
  // A topic that only ever appeared in the index is still a topic to retire.
  const index = store.index()
  if (!index.toLowerCase().includes(wanted)) return undefined
  for (const line of index.split('\n')) {
    const arrow = line.split('→')
    if (arrow.length < 2) continue
    const name = (arrow[0] ?? '').replace(/^\s*[-*]\s*/, '').trim().toLowerCase()
    if (name !== wanted) continue
    return (arrow[1] ?? '').trim().replace(/^topics\//, '')
  }
  return undefined
}

function normaliseAction(raw: string | undefined): DreamChange['action'] | undefined {
  const value = (raw ?? '').trim().toLowerCase()
  if (value === 'add' || value === 'update' || value === 'delete') return value
  return undefined
}

/** `[evt_1, evt_2]` or `evt_1, evt_2`, with or without roles. */
function parseEvidence(raw: string): FrontmatterItem[] {
  const inner = raw.trim().replace(/^\[/, '').replace(/\]$/, '')
  if (inner.trim() === '') return []
  const items: FrontmatterItem[] = []
  for (const part of inner.split(',')) {
    const entry = part.trim().replace(/^\{/, '').replace(/\}$/, '')
    const fields: Record<string, string> = {}
    for (const pair of entry.split(/[;；]/)) {
      const match = /^\s*([A-Za-z_]+)\s*[:：]\s*(.*?)\s*$/.exec(pair)
      if (match !== null) fields[match[1] ?? ''] = match[2] ?? ''
    }
    const id = (fields['id'] ?? entry).trim()
    if (id === '') continue
    items.push(fields['role'] === undefined ? { id } : { id, role: fields['role'] })
  }
  return items
}
