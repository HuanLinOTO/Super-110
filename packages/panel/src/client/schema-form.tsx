/**
 * One config row drawn from its own schema.
 *
 * The schema is the only description of the fields that exists, so the form is
 * derived from it instead of being written twice: a field added to a Config
 * shows up here with no change to this file.
 *
 * The form owns the values and the dirty set, and reports the patch upward. It
 * does not save: on the core row a model picker contributes fields to the same
 * write, so exactly one place may own the button.
 *
 * @module @super110/panel/client/schema-form
 */

import { useMemo, useState } from 'react'
import type { ReactElement } from 'react'
import type { ConfigEntry } from './api.ts'
import { buildPatch, fieldsOf, initialValues, type FieldSpec, type FormValues } from './schema-patch.ts'

export interface SchemaFormProps {
  readonly entry: ConfigEntry
  /** Paths another control already owns, so no field ends up with two inputs. */
  readonly skip?: readonly string[]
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

/** One row's control. */
function Control({
  row,
  value,
  onEdit,
}: {
  readonly row: FieldSpec
  readonly value: string | boolean
  readonly onEdit: (path: string, next: string | boolean) => void
}): ReactElement {
  if (row.kind === 'boolean') {
    return (
      <label className="s110-tick">
        <input
          type="checkbox"
          checked={value === true}
          onChange={(event) => onEdit(row.path, event.currentTarget.checked)}
        />
        <span>{row.label}</span>
      </label>
    )
  }
  const text = typeof value === 'boolean' ? '' : value
  const placeholder = placeholderOf(row)
  if (row.kind === 'select') {
    return (
      <label className="s110-field">
        <span className="s110-label">{row.label}</span>
        <select
          className="s110-input"
          value={text}
          onChange={(event) => onEdit(row.path, event.currentTarget.value)}
        >
          {(row.options ?? []).map((option) => (
            <option key={option.value} value={option.value}>{option.label}</option>
          ))}
        </select>
      </label>
    )
  }
  if (row.kind === 'number') {
    return (
      <label className="s110-field">
        <span className="s110-label">{row.label}</span>
        <input
          className="s110-input"
          type="number"
          value={text}
          {...(row.step === undefined ? {} : { step: row.step })}
          {...(placeholder === undefined ? {} : { placeholder })}
          onChange={(event) => onEdit(row.path, event.currentTarget.value)}
        />
      </label>
    )
  }
  if (row.kind === 'secret') {
    return (
      <label className="s110-field">
        <span className="s110-label">{row.label}</span>
        <input
          className="s110-input"
          type="password"
          autoComplete="off"
          value={text}
          onChange={(event) => onEdit(row.path, event.currentTarget.value)}
        />
      </label>
    )
  }
  const rows = row.kind === 'stringList' || row.kind === 'stringMap' ? 4 : 2
  return (
    <label className="s110-field">
      <span className="s110-label">{row.label}</span>
      <textarea
        className="s110-input"
        rows={rows}
        value={text}
        {...(placeholder === undefined ? {} : { placeholder })}
        onChange={(event) => onEdit(row.path, event.currentTarget.value)}
      />
    </label>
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
        <span className="s110-label">{row.label}</span>
        {(row.fields ?? []).map((child) => <Row key={child.path} row={child} values={values} onEdit={onEdit} />)}
      </div>
    )
  }
  return <Control row={row} value={values[row.path] ?? ''} onEdit={onEdit} />
}

/**
 * Draw one config row.
 *
 * Remount by `key` when the row's revision changes; the values then come from
 * the reloaded document instead of from a form that outlived its data.
 *
 * @param props - the entry, the paths to leave out, and the patch sink.
 * @returns the fields, or nothing when the row has none to edit.
 */
export function SchemaForm({ entry, skip, onChange }: SchemaFormProps): ReactElement | null {
  const rows = useMemo(() => omitting(fieldsOf(entry.schema), skip ?? []), [entry.schema, skip])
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
      {rows.map((row) => <Row key={row.path} row={row} values={values} onEdit={edit} />)}
    </div>
  )
}
