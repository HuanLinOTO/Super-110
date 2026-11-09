/**
 * Request validation.
 *
 * A write route validates before it calls the service, and reports what was
 * wrong. The panel is reachable from any browser on the host, so "the caller is
 * the page" is not an assumption worth making: every field is checked against
 * the shape the service declares.
 *
 * @module @super110/panel/validate
 */

import type { PreviewInput } from './contract.ts'

/** A parsed value, or the status and message to answer with. */
export type Validated<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly status: number; readonly error: string }

/**
 * Accept a value.
 *
 * @param value - the parsed value.
 * @returns a success result.
 */
export function accept<T>(value: T): Validated<T> {
  return { ok: true, value }
}

/**
 * Reject a value.
 *
 * @param error - what the caller got wrong.
 * @returns a failure result carrying 400.
 */
export function reject(error: string): Validated<never> {
  return { ok: false, status: 400, error }
}

/**
 * Read a list of strings: every entry non-empty, trimmed, order kept.
 *
 * @param field - field name, for the error message.
 * @param raw - the raw JSON value.
 * @returns the normalized ids.
 */
function readIds(field: string, raw: unknown): Validated<string[]> {
  if (!Array.isArray(raw)) return reject(field + ' must be an array of strings')
  const ids: string[] = []
  for (const entry of raw as unknown[]) {
    if (typeof entry !== 'string') return reject(field + ' must be an array of strings')
    const trimmed = entry.trim()
    if (trimmed === '') return reject(field + ' must not contain an empty entry')
    ids.push(trimmed)
  }
  return accept(ids)
}

/** A config patch plus the revision it was written against. */
export interface SettingsWrite {
  readonly patch: Record<string, unknown>
  /**
   * The fingerprint the form was rendered from; absent means "write over
   * whatever is there". A careful client always sends one.
   */
  readonly revision?: string
}

/**
 * Parse a config write.
 *
 * The patch itself is passed through untouched: the row's Schemastery schema is
 * the authority on which fields exist and what they accept, and re-deriving that
 * here would be a second, weaker opinion. Only the envelope is checked.
 *
 * @param body - the decoded request body.
 * @returns the patch and, when the caller sent one, the revision it saw.
 */
export function parseSettingsWrite(body: unknown): Validated<SettingsWrite> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return reject('body must be a JSON object')
  }
  const record = body as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (key !== 'patch' && key !== 'revision') return reject('unknown field: ' + key)
  }
  const patch = record['patch']
  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    return reject('patch must be a JSON object')
  }
  const revision = record['revision']
  if (revision !== undefined && (typeof revision !== 'string' || revision === '')) {
    return reject('revision must be a non-empty string')
  }
  return accept({
    patch: patch as Record<string, unknown>,
    ...(revision === undefined ? {} : { revision: revision as string }),
  })
}

/**
 * Parse a cancel request: a reason is required, because it is what the ticket
 * records and what the group is told.
 *
 * @param body - the decoded request body.
 * @returns the trimmed reason.
 */
export function parseCancel(body: unknown): Validated<{ reason: string }> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return reject('body must be a JSON object')
  }
  const raw = (body as Record<string, unknown>)['reason']
  if (typeof raw !== 'string') return reject('reason must be a string')
  const reason = raw.trim()
  if (reason === '') return reject('reason must not be empty')
  return accept({ reason })
}

/**
 * Parse an outbound preview request.
 *
 * @param body - the decoded request body.
 * @returns text, kind and attachments, in the shape the router takes.
 */
export function parsePreview(body: unknown): Validated<PreviewInput> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return reject('body must be a JSON object')
  }
  const record = body as Record<string, unknown>
  const text = record['text']
  if (text !== undefined && typeof text !== 'string') return reject('text must be a string')
  const kind = record['kind']
  if (kind !== undefined && kind !== 'progress' && kind !== 'conclusion') {
    return reject("kind must be 'progress' or 'conclusion'")
  }
  const rawAttachments = record['attachments']
  let attachments: string[] | undefined
  if (rawAttachments !== undefined) {
    const parsed = readIds('attachments', rawAttachments)
    if (!parsed.ok) return parsed
    attachments = parsed.value
  }
  const hasText = typeof text === 'string' && text.trim() !== ''
  const hasFiles = attachments !== undefined && attachments.length > 0
  if (!hasText && !hasFiles) return reject('text or attachments is required')
  return accept({
    ...(typeof text === 'string' ? { text } : {}),
    ...(kind === undefined ? {} : { kind }),
    ...(attachments === undefined ? {} : { attachments }),
  })
}
