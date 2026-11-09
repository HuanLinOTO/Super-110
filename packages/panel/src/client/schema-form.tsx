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
import type { ReactElement } from 'react'
import type { ConfigEntry } from './api.ts'
import {
  buildPatch,
  fieldsOf,
  initialValues,
  splitIntoGroups,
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

/** The text a multi-line control shows when the schema default has no textual form. */
function placeholderOf(row: FieldSpec): string | undefined {
  if (row.placeholder !== undefined) return row.placeholder
  // A map has to be typed with its separator; without this hint the field is a
  // box that refuses every line for a reason nobody can see.
  return row.kind === 'stringMap' ? 'key=value' : undefined
}

/** The name line: what the field is called, and what kind of value it takes. */
function Head({ row, id }: { readonly row: FieldSpec; readonly id: string }): ReactElement {
  return (
    <div className="s110-head">
      <label className="s110-name" htmlFor={id}>{row.label}</label>
      <span className="s110-spacer" />
      {row.range === undefined ? null : <span className="s110-range">{row.range}</span>}
      {row.type === undefined ? null : <span className="s110-type">{row.type}</span>}
    </div>
  )
}

/** The line under a control, when the schema wrote one. */
function Hint({ row }: { readonly row: FieldSpec }): ReactElement | null {
  return row.hint === undefined ? null : <p className="s110-hint">{row.hint}</p>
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
  const placeholder = placeholderOf(row)
  const carrier = placeholder === undefined ? {} : { placeholder }
  if (row.kind === 'select') {
    return (
      <select
        id={id}
        className="s110-input"
        value={text}
        onChange={(event) => onEdit(row.path, event.currentTarget.value)}
      >
        {(row.options ?? []).map((option) => (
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

/** One field: its name line, its control, and the sentence under it. */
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
  // A tick reads as its own row: the box, the name and the type on one line,
  // because a switch with a label above it and its control below is two rows
  // for something that has one bit of state.
  if (row.kind === 'boolean') {
    return (
      <div className="s110-field">
        <label className="s110-tick" htmlFor={id}>
          <input
            id={id}
            type="checkbox"
            checked={value === true}
            onChange={(event) => onEdit(row.path, event.currentTarget.checked)}
          />
          <span className="s110-name">{row.label}</span>
          <span className="s110-spacer" />
          {row.type === undefined ? null : <span className="s110-type">{row.type}</span>}
        </label>
        <Hint row={row} />
      </div>
    )
  }
  return (
    <div className="s110-field">
      <Head row={row} id={id} />
      <Control row={row} id={id} value={value} onEdit={onEdit} />
      <Hint row={row} />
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
export function SchemaForm({ entry, skip, groups, onChange }: SchemaFormProps): ReactElement | null {
  const rows = useMemo(() => omitting(fieldsOf(entry.schema), skip ?? []), [entry.schema, skip])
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
