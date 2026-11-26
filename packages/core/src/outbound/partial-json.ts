/**
 * Reading the string fields of a JSON object that is still being written.
 *
 * Tool arguments stream in as raw JSON text, one fragment at a time, and a
 * fragment boundary can fall anywhere: inside a key, between a backslash and
 * the character it escapes, or halfway through a `😀` pair. A
 * strict parser rejects every prefix; this one reports what each top-level
 * string field says so far and holds back exactly the characters that cannot
 * be decoded yet, so the prefix it returns only ever grows.
 *
 * @module @super110/core/outbound/partial-json
 */

/** One top-level string field as far as it has arrived. */
export interface PartialString {
  /** The decoded value so far. */
  readonly value: string
  /** Whether the closing quote has arrived. */
  readonly complete: boolean
}

const SIMPLE_ESCAPES: Readonly<Record<string, string>> = {
  '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t',
}

const isHighSurrogate = (unit: number): boolean => unit >= 0xd800 && unit <= 0xdbff
const isLowSurrogate = (unit: number): boolean => unit >= 0xdc00 && unit <= 0xdfff

function skipSpace(text: string, at: number): number {
  while (at < text.length && (text[at] === ' ' || text[at] === '\n' || text[at] === '\r' || text[at] === '\t')) at += 1
  return at
}

/** Four hex digits at `at` as one UTF-16 code unit, or undefined. */
function hexUnit(text: string, at: number): number | undefined {
  const digits = text.slice(at, at + 4)
  return /^[0-9a-fA-F]{4}$/.test(digits) ? Number.parseInt(digits, 16) : undefined
}

/**
 * Decode one string literal starting at its opening quote.
 *
 * Stops early, marked incomplete, at the end of the text or at anything that
 * is not valid JSON; in both cases `value` is the part known to be final.
 */
function readString(text: string, start: number): PartialString & { readonly end: number } {
  const parts: string[] = []
  let run = start + 1
  let at = run
  const stop = (end: number) => {
    parts.push(text.slice(run, end))
    return { value: parts.join(''), complete: false, end: text.length }
  }
  while (at < text.length) {
    const char = text[at]!
    if (char === '"') {
      parts.push(text.slice(run, at))
      return { value: parts.join(''), complete: true, end: at + 1 }
    }
    if (char !== '\\') {
      // A raw high surrogate as the very last character is half a code point.
      if (at === text.length - 1 && isHighSurrogate(char.charCodeAt(0))) return stop(at)
      at += 1
      continue
    }
    parts.push(text.slice(run, at))
    run = at
    const kind = text[at + 1]
    if (kind === undefined) return stop(at)
    const simple = SIMPLE_ESCAPES[kind]
    if (simple !== undefined) {
      parts.push(simple)
      at += 2
      run = at
      continue
    }
    if (kind !== 'u') return stop(at)
    if (at + 6 > text.length) return stop(at)
    const unit = hexUnit(text, at + 2)
    if (unit === undefined) return stop(at)
    if (isHighSurrogate(unit)) {
      // The pair is decoded together: a lone half would show as a broken glyph.
      const next = text.slice(at + 6, at + 12)
      if (next.length < 6 && /^(?:\\(?:u[0-9a-fA-F]{0,3})?)?$/.test(next)) return stop(at)
      const low = /^\\u[0-9a-fA-F]{4}$/.test(next) ? hexUnit(next, 2) : undefined
      if (low !== undefined && isLowSurrogate(low)) {
        parts.push(String.fromCharCode(unit, low))
        at += 12
        run = at
        continue
      }
    }
    parts.push(String.fromCharCode(unit))
    at += 6
    run = at
  }
  return stop(at)
}

/** The index just past one complete non-string value, or undefined if it has not ended. */
function skipValue(text: string, start: number): number | undefined {
  let depth = 0
  let at = start
  while (at < text.length) {
    const char = text[at]!
    if (char === '"') {
      const literal = readString(text, at)
      if (!literal.complete) return undefined
      at = literal.end
      continue
    }
    if (char === '{' || char === '[') depth += 1
    else if (char === '}' || char === ']') {
      if (depth === 0) return at
      depth -= 1
      if (depth === 0) return at + 1
    } else if (depth === 0 && (char === ',' || char === ' ' || char === '\n' || char === '\r' || char === '\t')) {
      return at
    }
    at += 1
  }
  return undefined
}

/**
 * Every top-level string field of a JSON object prefix, in arrival order.
 *
 * A field appears once its key and opening quote have arrived; its value is
 * the decoded prefix so far. Fields with non-string values are skipped, and
 * reading stops at the first byte that cannot be part of a valid object.
 *
 * @param json - the argument text received so far.
 * @returns field name to partial value.
 */
export function partialStringFields(json: string): ReadonlyMap<string, PartialString> {
  const fields = new Map<string, PartialString>()
  let at = skipSpace(json, 0)
  if (json[at] !== '{') return fields
  at += 1
  for (;;) {
    at = skipSpace(json, at)
    if (json[at] === ',') {
      at += 1
      continue
    }
    if (json[at] !== '"') return fields
    const key = readString(json, at)
    if (!key.complete) return fields
    at = skipSpace(json, key.end)
    if (json[at] !== ':') return fields
    at = skipSpace(json, at + 1)
    if (at >= json.length) return fields
    if (json[at] === '"') {
      const value = readString(json, at)
      fields.set(key.value, { value: value.value, complete: value.complete })
      if (!value.complete) return fields
      at = value.end
      continue
    }
    const end = skipValue(json, at)
    if (end === undefined) return fields
    at = end
  }
}
