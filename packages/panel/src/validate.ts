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

import type { GroupPolicyPatch, PreviewInput } from './contract.ts'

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
 * Read a list of ids: every entry a non-empty string, trimmed, order kept.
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
    if (trimmed === '') return reject(field + ' must not contain an empty id')
    ids.push(trimmed)
  }
  return accept(ids)
}

/** The only patch keys `setGroupPolicy` accepts. */
const PATCH_FIELDS = ['allowGroups', 'adminOnlyGroups', 'allowPrivate'] as const

/**
 * Parse a group-policy patch.
 *
 * @param body - the decoded request body.
 * @returns three normalized allow lists, never empty of keys.
 */
export function parseGroupPatch(body: unknown): Validated<GroupPolicyPatch> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return reject('body must be a JSON object')
  }
  const record = body as Record<string, unknown>
  for (const key of Object.keys(record)) {
    if (!(PATCH_FIELDS as readonly string[]).includes(key)) return reject('unknown field: ' + key)
  }
  const patch: {
    allowGroups?: readonly string[]
    adminOnlyGroups?: readonly string[]
    allowPrivate?: readonly string[]
  } = {}
  for (const field of PATCH_FIELDS) {
    if (!Object.hasOwn(record, field)) continue
    const ids = readIds(field, record[field])
    if (!ids.ok) return ids
    patch[field] = ids.value
  }
  if (Object.keys(patch).length === 0) return reject('body must set at least one of ' + PATCH_FIELDS.join(', '))
  return accept(patch)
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
