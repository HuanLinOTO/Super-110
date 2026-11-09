/**
 * Schema to form fields, form values to a write patch.
 *
 * Kept free of React so it can be tested without a DOM: the panel ships no test
 * renderer, and the interesting part of a settings form is the conversion, not
 * the markup. Nothing here decides what is *valid* — the row's own Schemastery
 * schema is the only authority — it only decides what to draw and what to send.
 *
 * @module @super110/panel/client/schema-patch
 */

/** Which control a field gets. Chosen from the schema, never configured. */
export type FieldKind =
  | 'text' | 'multiline' | 'secret' | 'number' | 'boolean' | 'select' | 'stringList' | 'stringMap' | 'group'

/** One choice of a `select`. */
export interface SelectOption {
  readonly value: string
  readonly label: string
}

/** One row of a settings form. */
export interface FieldSpec {
  /** Dotted path from the entry root; nested objects keep their position through this. */
  readonly path: string
  /** The field's name: the schema's `description`, or its key when it has none. */
  readonly label: string
  readonly kind: FieldKind
  /**
   * What the field is for, in one line: the schema's `comment`.
   *
   * Separate from {@link label} on purpose — a name is a name, and the moment a
   * parenthetical is glued onto it the form is explaining itself inside its own
   * headings, which reads as neither a label nor a sentence.
   *
   * Absent when the comment went into the empty control instead: see
   * {@link placeholder}.
   */
  readonly hint?: string
  /** The bounds the schema enforces, e.g. `1–16`, when it has any. */
  readonly range?: string
  /**
   * What an empty control shows.
   *
   * The schema default when it has a textual form; the comment when it has
   * none, because those are exactly the fields whose comment says what empty
   * means (`留空用 …`). Deliberately not written unless the person typed.
   */
  readonly placeholder?: string
  readonly step?: number
  readonly options?: readonly SelectOption[]
  /** Present exactly on `group` fields. */
  readonly fields?: readonly FieldSpec[]
}

/** Form values as the controls hold them: text or a tick, never a parsed number. */
export type FormValues = Record<string, string | boolean>

/**
 * The shape `Schema#toJSON` produces. Every member is optional because the
 * schema crosses the wire as plain JSON and a field this file does not know
 * about must not crash the form.
 */
interface RawNode {
  readonly type?: unknown
  readonly meta?: Record<string, unknown>
  readonly dict?: Record<string, unknown>
  readonly list?: readonly unknown[]
  readonly inner?: unknown
  readonly value?: unknown
  readonly refs?: Record<string, unknown>
  readonly uid?: unknown
}

/**
 * Narrow a value to a schema node.
 *
 * A Schemastery schema is a callable object, so a live Config handed straight to
 * the form is a `function` to `typeof` while the same schema after a JSON round
 * trip is an `object`. Both have to narrow, or the page draws an empty card for
 * the one shape it happens to receive.
 */
function asNode(raw: unknown): RawNode | undefined {
  if (raw === null || (typeof raw !== 'object' && typeof raw !== 'function')) return undefined
  return typeof (raw as RawNode).type === 'string' ? (raw as RawNode) : undefined
}

/**
 * Follow one edge of the schema graph.
 *
 * `toJSON()` deduplicates by emitting `{ uid, refs }` with numeric edges. A
 * server that forwarded that JSON unchanged therefore hands us numbers where a
 * tree would have nodes; both shapes are walked by resolving through `refs`.
 */
function deref(raw: unknown, refs: Record<string, unknown> | undefined): RawNode | undefined {
  if (typeof raw === 'number') return refs === undefined ? undefined : asNode(refs[String(raw)])
  return asNode(raw)
}

/** A schema value resolved to its object node, plus the ref table its edges point into. */
interface Resolved {
  readonly node: RawNode
  readonly refs: Record<string, unknown> | undefined
}

/**
 * Resolve a whole `schema` value, whichever of the three shapes arrived.
 *
 * A live schema is callable and carries its children directly; the same schema
 * after `toJSON()` is either a node with numeric edges or a bare
 * `{ uid, refs }` envelope with no type of its own. All three have to resolve,
 * because which one reaches the browser depends on how the server forwarded it.
 */
function resolveSchema(schema: unknown): Resolved | undefined {
  const direct = asNode(schema)
  if (direct !== undefined) {
    if (typeof direct.uid === 'number' && direct.refs !== undefined) {
      const node = asNode(direct.refs[String(direct.uid)])
      return node === undefined ? undefined : { node, refs: direct.refs }
    }
    return { node: direct, refs: direct.refs }
  }
  if (schema === null || typeof schema !== 'object') return undefined
  const envelope = schema as RawNode
  if (typeof envelope.uid !== 'number' || envelope.refs === undefined) return undefined
  const node = asNode(envelope.refs[String(envelope.uid)])
  return node === undefined ? undefined : { node, refs: envelope.refs }
}

/** Stringify a schema default for use as a placeholder, or nothing when it has no textual form. */
function placeholderOf(meta: Record<string, unknown>): string | undefined {
  const fallback = meta['default']
  if (fallback === undefined || fallback === null) return undefined
  if (typeof fallback === 'string') return fallback === '' ? undefined : fallback
  if (typeof fallback === 'number' || typeof fallback === 'boolean') return String(fallback)
  return undefined
}

/** Label a literal as it is written in the schema: an empty literal is the "follow the default" choice. */
function labelOfLiteral(value: unknown): string {
  const text = value === undefined || value === null ? '' : String(value)
  return text === '' ? '默认' : text
}

/** The bounds a number schema enforces, when it enforces any. */
function rangeOf(meta: Record<string, unknown>): string | undefined {
  const min = typeof meta['min'] === 'number' ? meta['min'] : undefined
  const max = typeof meta['max'] === 'number' ? meta['max'] : undefined
  if (min !== undefined && max !== undefined) return min + '–' + max
  if (min !== undefined) return '≥ ' + min
  if (max !== undefined) return '≤ ' + max
  return undefined
}

/** The parts every row shares: what it is called and the bounds it enforces. */
function headOf(path: string, label: string, node: RawNode): Pick<FieldSpec, 'path' | 'label' | 'range'> {
  const range = node.type === 'number' ? rangeOf(node.meta ?? {}) : undefined
  return { path, label, ...(range === undefined ? {} : { range }) }
}

/** Read a `union` of literals as a choice list; anything else is not an enumeration and gets no control. */
function optionsOf(node: RawNode, refs: Record<string, unknown> | undefined): readonly SelectOption[] {
  const options: SelectOption[] = []
  for (const entry of node.list ?? []) {
    const child = deref(entry, refs)
    if (child === undefined || child.type !== 'const') return []
    options.push({ value: String(child.value ?? ''), label: labelOfLiteral(child.value) })
  }
  return options
}

/** Every row of one object node. */
function rowsOf(
  dict: Record<string, unknown> | undefined,
  refs: Record<string, unknown> | undefined,
  prefix: string,
): FieldSpec[] {
  if (dict === undefined) return []
  const rows: FieldSpec[] = []
  for (const [key, edge] of Object.entries(dict)) {
    const child = deref(edge, refs)
    if (child === undefined) continue
    // The schema's own description is the label when it has one: it is written
    // next to the field it describes, in the same language as the rest of the
    // page, and it beats a camelCase key printed at a person.
    const described = child.meta?.['description']
    const label = typeof described === 'string' && described !== '' ? described : key
    const row = rowOf(prefix + key, label, child, refs)
    if (row !== undefined) rows.push(row)
  }
  return rows
}

/** Whether a control can show a placeholder at all: a tick box and a choice list cannot. */
function showsPlaceholder(kind: FieldKind): boolean {
  return kind === 'text'
    || kind === 'number'
    || kind === 'secret'
    || kind === 'multiline'
    || kind === 'stringList'
    || kind === 'stringMap'
}

/**
 * The words a row carries: what its empty box says, and the line left under its
 * name once that box has taken what it can.
 *
 * A default with a textual form is the placeholder — an empty box naming the
 * value it will use is one field, not a field and a caption. The comment takes
 * that place when the default has no textual form (an empty string, a list, a
 * map), because those are the comments that say what empty means; and a comment
 * that moved into the box is not printed again underneath it.
 *
 * @param row - the control this row got.
 * @param node - its schema node, which is where both strings live.
 * @returns the placeholder, the hint, or both.
 */
function textOf(row: FieldSpec, node: RawNode): Pick<FieldSpec, 'placeholder' | 'hint'> {
  const comment = node.meta?.['comment']
  const said = typeof comment === 'string' && comment !== '' ? comment : undefined
  const fallback = placeholderOf(node.meta ?? {})
  if (fallback !== undefined) {
    return said === undefined ? { placeholder: fallback } : { placeholder: fallback, hint: said }
  }
  if (said === undefined) return {}
  return showsPlaceholder(row.kind) ? { placeholder: said } : { hint: said }
}

/** One schema node as a form row, or nothing when it has no control this form can draw honestly. */
function rowOf(
  path: string,
  label: string,
  node: RawNode,
  refs: Record<string, unknown> | undefined,
): FieldSpec | undefined {
  const row = draftOf(path, label, node, refs)
  return row === undefined ? undefined : { ...row, ...textOf(row, node) }
}

/** The control one node gets, before the words that go with it. */
function draftOf(
  path: string,
  label: string,
  node: RawNode,
  refs: Record<string, unknown> | undefined,
): FieldSpec | undefined {
  const meta = node.meta ?? {}
  switch (node.type) {
    case 'object':
      return { ...headOf(path, label, node), kind: 'group', fields: rowsOf(node.dict, refs, path + '.') }
    case 'union': {
      const options = optionsOf(node, refs)
      // A union of anything but literals cannot be a `select`; guessing a control
      // for it would offer values the schema then refuses.
      return options.length === 0 ? undefined : { ...headOf(path, label, node), kind: 'select', options }
    }
    case 'const':
      return {
        ...headOf(path, label, node),
        kind: 'select',
        options: [{ value: String(node.value ?? ''), label: labelOfLiteral(node.value) }],
      }
    case 'array': {
      const inner = deref(node.inner, refs)
      // Only a flat list of strings can be edited one-per-line.
      return inner?.type === 'string' ? { ...headOf(path, label, node), kind: 'stringList' } : undefined
    }
    case 'dict': {
      const inner = deref(node.inner, refs)
      return inner?.type === 'string' ? { ...headOf(path, label, node), kind: 'stringMap' } : undefined
    }
    case 'number': {
      const step = typeof meta['step'] === 'number' ? meta['step'] : undefined
      return { ...headOf(path, label, node), kind: 'number', ...(step === undefined ? {} : { step }) }
    }
    case 'boolean':
      return { ...headOf(path, label, node), kind: 'boolean' }
    case 'string': {
      // The role is what tells a one-line field from a paragraph from a
      // credential: three shapes the schema already knows and a bare `string`
      // does not say out loud.
      const kind: FieldKind = meta['role'] === 'secret'
        ? 'secret'
        : meta['role'] === 'multiline'
          ? 'multiline'
          : 'text'
      return { ...headOf(path, label, node), kind }
    }
    default:
      // An unknown type is drawn as text rather than dropped: a field a person
      // cannot see is a field they cannot fix, and the server still validates it.
      return { ...headOf(path, label, node), kind: 'text' }
  }
}

/**
 * The rows of an entry's form.
 *
 * @param schema - the entry's schema, nested or in `refs` form.
 * @returns top-level rows; empty when the schema is not an object.
 */
export function fieldsOf(schema: unknown): readonly FieldSpec[] {
  const resolved = resolveSchema(schema)
  if (resolved === undefined || resolved.node.type !== 'object') return []
  return rowsOf(resolved.node.dict, resolved.refs, '')
}

/** One titled block of a form. */
export interface FormGroup {
  /** The block's title; absent for the trailing block of fields nobody listed. */
  readonly title?: string
  readonly fields: readonly FieldSpec[]
}

/**
 * A block of field names claimed for one row.
 *
 * Structurally the same shape the wire carries, declared here so this module
 * keeps needing nothing but the schema it is handed.
 */
export interface GroupClaim {
  readonly row: string
  readonly title: string
  /** Top-level field names, in display order. */
  readonly fields: readonly string[]
}

/**
 * Cut one row's form into titled blocks.
 *
 * A field no block names is not dropped: it lands in a trailing untitled block,
 * so a schema that grew a field still shows it before anybody updates the list.
 * A block whose fields have all gone is dropped for the mirror reason — an empty
 * heading is a heading a person learns to skip.
 *
 * @param fields - rows from {@link fieldsOf}.
 * @param groups - every block claimed for this section.
 * @param row - the row being drawn.
 * @returns the blocks in claimed order, then the leftovers; one untitled block
 *   when the row claims none.
 */
export function splitIntoGroups(
  fields: readonly FieldSpec[],
  groups: readonly GroupClaim[],
  row: string,
): readonly FormGroup[] {
  const mine = groups.filter((group) => group.row === row)
  if (mine.length === 0) return [{ fields }]
  const byPath = new Map(fields.map((field) => [field.path, field]))
  const claimed = new Set<string>()
  const blocks: FormGroup[] = []
  for (const group of mine) {
    const picked = group.fields.flatMap((name) => {
      const field = byPath.get(name)
      if (field === undefined) return []
      claimed.add(name)
      return [field]
    })
    if (picked.length > 0) blocks.push({ title: group.title, fields: picked })
  }
  const rest = fields.filter((field) => !claimed.has(field.path))
  if (rest.length > 0) blocks.push({ fields: rest })
  return blocks
}

/** Read one dotted path out of a value object. */
function readPath(value: unknown, path: string): unknown {
  let cursor: unknown = value
  for (const segment of path.split('.')) {
    if (cursor === null || typeof cursor !== 'object') return undefined
    cursor = (cursor as Record<string, unknown>)[segment]
  }
  return cursor
}

/** Render one value the way its control holds it. */
function holdAs(kind: FieldKind, raw: unknown): string | boolean {
  if (kind === 'boolean') return raw === true
  if (kind === 'stringList') {
    return Array.isArray(raw) ? raw.filter((item) => typeof item === 'string').join('\n') : ''
  }
  if (kind === 'stringMap') {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return ''
    return Object.entries(raw as Record<string, unknown>)
      .map(([key, value]) => key + '=' + String(value))
      .join('\n')
  }
  return raw === undefined || raw === null ? '' : String(raw)
}

/**
 * The starting values of a form.
 *
 * @param fields - rows from {@link fieldsOf}.
 * @param value - the entry's current value.
 * @returns one entry per row, keyed by dotted path.
 */
export function initialValues(fields: readonly FieldSpec[], value: unknown): FormValues {
  const values: FormValues = {}
  const visit = (rows: readonly FieldSpec[]): void => {
    for (const row of rows) {
      if (row.kind === 'group') {
        visit(row.fields ?? [])
        continue
      }
      values[row.path] = holdAs(row.kind, readPath(value, row.path))
    }
  }
  visit(fields)
  return values
}

/** Every row that holds a value (groups only hold children). */
function leavesOf(fields: readonly FieldSpec[]): readonly FieldSpec[] {
  const leaves: FieldSpec[] = []
  const visit = (rows: readonly FieldSpec[]): void => {
    for (const row of rows) {
      if (row.kind === 'group') visit(row.fields ?? [])
      else leaves.push(row)
    }
  }
  visit(fields)
  return leaves
}

/** Non-empty trimmed lines of a multi-line control. */
function linesOf(raw: string | boolean | undefined): readonly string[] {
  if (typeof raw !== 'string') return []
  return raw.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== '')
}

/** Convert one control value into what the schema expects, or nothing when it is not a value at all. */
function valueOf(row: FieldSpec, raw: string | boolean | undefined): unknown {
  if (raw === undefined) return undefined
  switch (row.kind) {
    case 'boolean':
      return raw === true
    case 'number': {
      const text = typeof raw === 'string' ? raw.trim() : ''
      // Empty means "left alone", not zero: writing 0 here would silently clamp a
      // field the person never touched.
      if (text === '') return undefined
      const parsed = Number(text)
      return Number.isFinite(parsed) ? parsed : undefined
    }
    case 'stringList':
      return [...linesOf(raw)]
    case 'stringMap': {
      const map: Record<string, string> = {}
      for (const line of linesOf(raw)) {
        const at = line.indexOf('=')
        // A line without `key=` is not a mapping entry; dropping it beats inventing a key.
        if (at <= 0) continue
        map[line.slice(0, at).trim()] = line.slice(at + 1).trim()
      }
      return map
    }
    default:
      return typeof raw === 'string' ? raw : String(raw)
  }
}

/** Write one dotted path into a growing object. */
function assignAt(target: Record<string, unknown>, path: readonly string[], value: unknown): void {
  let cursor = target
  for (let index = 0; index < path.length - 1; index++) {
    const key = path[index]
    if (key === undefined) return
    const next = cursor[key]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) {
      const created: Record<string, unknown> = {}
      cursor[key] = created
      cursor = created
      continue
    }
    cursor = next as Record<string, unknown>
  }
  const last = path[path.length - 1]
  if (last !== undefined) cursor[last] = value
}

/**
 * Build the write patch.
 *
 * Only rows the person actually changed travel: sending untouched fields would
 * write this form's idea of the defaults over whatever another writer just set.
 *
 * @param fields - rows from {@link fieldsOf}.
 * @param values - current control values.
 * @param dirty - paths the person edited.
 * @returns the patch, nested the way the schema is.
 */
export function buildPatch(
  fields: readonly FieldSpec[],
  values: FormValues,
  dirty: ReadonlySet<string>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  for (const row of leavesOf(fields)) {
    if (!dirty.has(row.path)) continue
    const converted = valueOf(row, values[row.path])
    if (converted === undefined) continue
    assignAt(patch, row.path.split('.'), converted)
  }
  return patch
}
