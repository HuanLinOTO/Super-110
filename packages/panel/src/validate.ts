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
