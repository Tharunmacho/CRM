import { useId } from 'react'
import { ArrowDown, ArrowUp, Plus, Sparkles, Trash2, type LucideIcon } from 'lucide-react'
import { IconButton, Input } from '@/shared/ui/primitives'
import { SerialHead } from '@/shared/ui/table-serial'
import { isBlank, isBlankRow } from '../form-model'
import { FieldError } from './fill-controls'
import { SOURCE_CHIP_TEXT, type FillColumn, type SourceChip } from './fill-fields'

interface Copy { noun: string; add: string; empty: string }

function RowCell({ column, value, error, canWork, onChange }: { column: FillColumn; value: string; error?: string; canWork: boolean; onChange: (value: string) => void }) {
  const id = useId()
  if (!canWork) {
    return (
      <div className="aff-field is-readonly">
        <div className="aff-value">{isBlank(value) ? <span className="aff-empty">Not added</span> : <span className="aff-text">{value}</span>}</div>
      </div>
    )
  }
  return (
    <div className={error ? 'aff-field has-error' : 'aff-field'}>
      <label className="sr-only" htmlFor={id}>{column.label}</label>
      <Input id={id} value={value} placeholder={column.placeholder} inputMode={column.inputMode} maxLength={column.maxLength} autoComplete="off" aria-invalid={error ? true : undefined}
        onChange={(event) => onChange(column.inputMode ? event.target.value.replace(/\D/g, '') : event.target.value)} />
      {error && <FieldError>{error}</FieldError>}
    </div>
  )
}

export function FillRows<T extends { rowId: string }>({ kind, dataField, rows, columns, valueOf, errors, errorPrefix, canWork, chip, copy, icon: Icon, onChange, onAdd, onMove, onRemove }: {
  kind: 'education' | 'experience'
  /** The missing item this list answers to (`education`, `experience.history`), so "Fill in" lands on it. */
  dataField: string
  rows: T[]
  columns: FillColumn[]
  valueOf: (row: T, key: string) => string
  errors: Record<string, string>
  errorPrefix: string
  canWork: boolean
  chip: SourceChip | null
  copy: Copy
  icon: LucideIcon
  onChange: (rowId: string, key: string, value: string) => void
  onAdd: () => void
  onMove: (rowId: string, direction: -1 | 1) => void
  onRemove: (rowId: string) => void
}) {
  const shown = canWork ? rows : rows.filter((row) => !isBlankRow(row))
  return (
    <div className="aff-rows" data-field={dataField}>
      {chip && <div className="aff-rows-bar"><p className="aff-note"><Sparkles aria-hidden="true" /> {SOURCE_CHIP_TEXT[chip]}. Check it before you save.</p></div>}
      {shown.length === 0 ? (
        <div className="aff-rows-empty">
          <Icon aria-hidden="true" />
          <p>{copy.empty}</p>
        </div>
      ) : (
        <div className="aff-row-scroll" role="region" aria-label={kind} tabIndex={0}>
          <table className="aff-row-table" aria-label={kind}>
            <thead><tr>
              <SerialHead />
              {columns.map(column => <th scope="col" key={column.key}>{column.label}</th>)}
              {canWork && <th scope="col">Actions</th>}
            </tr></thead>
            <tbody>{shown.map((row, index) => {
              const at = rows.indexOf(row)
              const noun = copy.noun.toLowerCase()
              return <tr key={row.rowId}>
                <th scope="row">{index + 1}</th>
                {columns.map(column => <td key={column.key}>
                  <RowCell column={column} value={valueOf(row, column.key)} canWork={canWork} error={errors[`${errorPrefix}.${at}.${column.key}`]} onChange={value => onChange(row.rowId, column.key, value)} />
                </td>)}
                {canWork && <td><div className="aff-row-ctl">
                  <IconButton label={`Move ${noun} ${index + 1} up`} disabled={at === 0} onClick={() => onMove(row.rowId, -1)}><ArrowUp className="h-4 w-4" /></IconButton>
                  <IconButton label={`Move ${noun} ${index + 1} down`} disabled={at === rows.length - 1} onClick={() => onMove(row.rowId, 1)}><ArrowDown className="h-4 w-4" /></IconButton>
                  <IconButton label={`Remove ${noun} ${index + 1}`} tone="danger" onClick={() => onRemove(row.rowId)}><Trash2 className="h-4 w-4" /></IconButton>
                </div></td>}
              </tr>
            })}</tbody>
          </table>
        </div>
      )}
      {canWork && (
        <button type="button" className="aff-add" disabled={rows.length >= 30} onClick={onAdd}><Plus aria-hidden="true" />{copy.add}</button>
      )}
    </div>
  )
}
