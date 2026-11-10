/**
 * One config row drawn from its own schema.
 *
 * The schema is the only description of the fields that exists, so the form is
 * derived from it instead of being written twice: a field added to a Config
 * shows up here with no change to this file.
 *
 * A field is three lines — its name (with what kind of value it takes), its
 * control, and one sentence about what it does — because the schema says all
 * three and a form that shows only the name makes a person hover, guess, and
 * read the patch file. The blocks those fields are cut into are the section's
 * call, not the schema's: see `splitIntoGroups`.
 *
 * The form owns the values and the dirty set, and reports the patch upward. It
 * does not save: on the core row a model picker contributes fields to the same
 * write, so exactly one place may own the button.
 *
 * @module @super110/panel/client/schema-form
 */

import { useId, useMemo, useState } from 'react'
import type { ReactElement, ReactNode } from 'react'
import type { ConfigEntry } from './api.ts'
import {
  buildPatch,
  fieldsOf,
  initialValues,
  splitIntoGroups,
  type ChoiceTable,
  type FieldKind,
  type FieldSpec,
  type FormValues,
  type GroupClaim,
} from './schema-patch.ts'

export interface SchemaFormProps {
  readonly entry: ConfigEntry
  /** Paths another control already owns, so no field ends up with two inputs. */
  readonly skip?: readonly string[]
  /** Blocks claimed for this row; a field outside every block lands in a trailing one. */
  readonly groups?: readonly GroupClaim[]
  /** Value domains the host owns, keyed by schema role; see {@link ChoiceTable}. */
  readonly choices?: ChoiceTable | undefined
  /** Receives the patch of the fields the person actually edited. */
  readonly onChange: (patch: Record<string, unknown>) => void
}

/** Drop the rows another control owns, at any depth. */
function omitting(rows: readonly FieldSpec[], skip: readonly string[]): readonly FieldSpec[] {
  return rows.flatMap((row) => {
    if (skip.includes(row.path)) return []
    if (row.kind !== 'group') return [row]
    return [{ ...row, fields: omitting(row.fields ?? [], skip) }]
  })
}

/**
 * The one piece of markup a hint may carry: `[text](url)`.
 *
 * A hint that says "make a classic token" is advice; a hint that hands over the
 * page with the two scopes already ticked is the same advice, done. Only links
 * are recognized — anything richer belongs in a schema field, not in a comment.
 *
 * @param text - the field's comment, as the schema wrote it.
 * @returns the text with each link turned into an anchor.
 */
function hintNodes(text: string): ReactNode[] {
  const nodes: ReactNode[] = []
  const pattern = /\[([^\]]+)\]\(([^)\s]+)\)/g
  let from = 0
  for (let found = pattern.exec(text); found !== null; found = pattern.exec(text)) {
    const [whole, title, href] = found
    if (whole === undefined || title === undefined || href === undefined) continue
    if (found.index > from) nodes.push(text.slice(from, found.index))
    nodes.push(
      <a key={found.index} href={href} target="_blank" rel="noreferrer">
        {title}
      </a>,
    )
    from = found.index + whole.length
  }
  if (from < text.length) nodes.push(text.slice(from))
  return nodes
}

/** The left column: what the field is called, its bounds, and the sentence its box could not hold. */
function Label({ row, id }: { readonly row: FieldSpec; readonly id: string }): ReactElement {
  return (
    <div className="s110-label">
      <div className="s110-head">
        <label className="s110-name" htmlFor={id}>{row.label}</label>
        {row.range === undefined ? null : <span className="s110-range">{row.range}</span>}
      </div>
      {row.hint === undefined ? null : <p className="s110-hint">{hintNodes(row.hint)}</p>}
    </div>
  )
}

/** The control itself, chosen by the field's kind. */
function Control({
  row,
  id,
  value,
  onEdit,
}: {
  readonly row: FieldSpec
  readonly id: string
  readonly value: string | boolean
  readonly onEdit: (path: string, next: string | boolean) => void
}): ReactElement {
  const text = typeof value === 'boolean' ? '' : value
  const carrier = row.placeholder === undefined ? {} : { placeholder: row.placeholder }
  if (row.kind === 'boolean') {
    return (
      <input
        id={id}
        className="s110-check"
        type="checkbox"
        checked={value === true}
        onChange={(event) => onEdit(row.path, event.currentTarget.checked)}
      />
    )
  }
  if (row.kind === 'select') {
    const options = row.options ?? []
    // A value the host stopped publishing still has to be visible: a select
    // that renders blank reads as "nothing set", and the next save would write
    // whichever option the browser fell back to.
    const stray = text !== '' && !options.some((option) => option.value === text)
    return (
      <select
        id={id}
        className="s110-input"
        value={text}
        onChange={(event) => onEdit(row.path, event.currentTarget.value)}
      >
        {stray ? <option value={text}>{text}</option> : null}
        {options.map((option) => (
          <option key={option.value} value={option.value}>{option.label}</option>
        ))}
      </select>
    )
  }
  if (row.kind === 'number') {
    return (
      <input
        id={id}
        className="s110-input"
        type="number"
        value={text}
        {...(row.step === undefined ? {} : { step: row.step })}
        {...carrier}
        onChange={(event) => onEdit(row.path, event.currentTarget.value)}
      />
    )
  }
  if (row.kind === 'secret') {
    return (
      <input
        id={id}
        className="s110-input"
        type="password"
        autoComplete="off"
        value={text}
        onChange={(event) => onEdit(row.path, event.currentTarget.value)}
      />
    )
  }
  if (row.kind === 'text') {
    return (
      <input
        id={id}
        className="s110-input"
        type="text"
        value={text}
        {...carrier}
        onChange={(event) => onEdit(row.path, event.currentTarget.value)}
      />
    )
  }
  const rows = row.kind === 'stringList' || row.kind === 'stringMap' ? 4 : 3
  return (
    <textarea
      id={id}
      className="s110-input"
      rows={rows}
      value={text}
      {...carrier}
      onChange={(event) => onEdit(row.path, event.currentTarget.value)}
    />
  )
}

/** Kinds whose control needs the width of the row rather than of a column. */
const WIDE: ReadonlySet<FieldKind> = new Set<FieldKind>(['multiline', 'stringList', 'stringMap'])

/** One field: what it is on the left, what holds it on the right. */
function Field({
  row,
  value,
  onEdit,
}: {
  readonly row: FieldSpec
  readonly value: string | boolean
  readonly onEdit: (path: string, next: string | boolean) => void
}): ReactElement {
  const id = useId()
  return (
    <div className="s110-field" data-wide={WIDE.has(row.kind) ? '' : undefined}>
      <Label row={row} id={id} />
      <div className="s110-control">
        <Control row={row} id={id} value={value} onEdit={onEdit} />
      </div>
    </div>
  )
}

/** A row, or a nested block of rows. */
function Row({
  row,
  values,
  onEdit,
}: {
  readonly row: FieldSpec
  readonly values: FormValues
  readonly onEdit: (path: string, next: string | boolean) => void
}): ReactElement {
  if (row.kind === 'group') {
    return (
      <div className="s110-group">
        <div className="s110-groupname">{row.label}</div>
        {(row.fields ?? []).map((child) => <Row key={child.path} row={child} values={values} onEdit={onEdit} />)}
      </div>
    )
  }
  return <Field row={row} value={values[row.path] ?? ''} onEdit={onEdit} />
}

/**
 * Draw one config row.
 *
 * Remount by `key` when the row's revision changes; the values then come from
 * the reloaded document instead of from a form that outlived its data.
 *
 * @param props - the entry, the paths to leave out, the claimed blocks, and the patch sink.
 * @returns the fields, or nothing when the row has none to edit.
 */
export function SchemaForm({ entry, skip, groups, choices, onChange }: SchemaFormProps): ReactElement | null {
  const rows = useMemo(
    () => omitting(fieldsOf(entry.schema, choices), skip ?? []),
    [entry.schema, skip, choices],
  )
  const blocks = useMemo(() => splitIntoGroups(rows, groups ?? [], entry.ns), [rows, groups, entry.ns])
  const baseline = useMemo(() => initialValues(rows, entry.value), [rows, entry.value])
  const [values, setValues] = useState<FormValues>(() => baseline)
  const [dirty, setDirty] = useState<ReadonlySet<string>>(() => new Set<string>())

  const edit = (path: string, next: string | boolean): void => {
    const updated = { ...values, [path]: next }
    const nextDirty = new Set(dirty)
    // Typing a value back to what it was is not an edit; sending it would write
    // this form's copy over a concurrent change for no reason.
    if (next === baseline[path]) nextDirty.delete(path)
    else nextDirty.add(path)
    setValues(updated)
    setDirty(nextDirty)
    onChange(buildPatch(rows, updated, nextDirty))
  }

  if (rows.length === 0) return null
  return (
    <div className="s110-form">
      {blocks.map((block, index) => (
        <section className="s110-block" key={block.title ?? 'rest-' + String(index)}>
          {block.title === undefined ? null : <h3 className="s110-blockname">{block.title}</h3>}
          {block.fields.map((row) => <Row key={row.path} row={row} values={values} onEdit={edit} />)}
        </section>
      ))}
    </div>
  )
}
