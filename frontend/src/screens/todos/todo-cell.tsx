import { useState, type ChangeEvent, type FocusEvent, type KeyboardEvent } from 'react'
import { AutoTextarea, Select } from '@/shared/ui/primitives'
import { DatePicker } from '@/shared/ui/date-picker'
import { CELL_LIMIT, formatNumber, type SheetColumn } from './sheet-model'

export const nativeCellSizing = typeof CSS !== 'undefined' && CSS.supports('field-sizing', 'content')

export type CellKeyEvent = KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>

interface Props {
  column: SheetColumn
  value: string
  /** What screen readers hear, e.g. "Interviews, entry 2, Candidate". */
  label: string
  /** The grid position, "row:column", that Enter and focus jumps look up. */
  at: string
  onChange: (value: string) => void
  onKeyDown?: (event: CellKeyEvent) => void
  onFocus?: (event: FocusEvent<HTMLTextAreaElement | HTMLInputElement>) => void
  /** A cell inside the Edit dialog is a bordered field, not a grid cell. */
  boxed?: boolean
  passport?: boolean
  rows?: number
}

/** A number keeps digits, a sign, a decimal point and thousand separators while it is typed. */
const numberText = (text: string) => text.replace(/[^0-9.,\-+]/g, '')

/** The editor of one cell, chosen by the column's type: text, long text, dropdown, date or number. */
export function CellEditor({ column, value, label, at, onChange, onKeyDown, onFocus, boxed, passport, rows = 1 }: Props) {
  const [typing, setTyping] = useState(false)
  const className = boxed ? 'ui-input td-editor-input' : 'td-cell-input'
  if (column.kind === 'dropdown') {
    const known = column.options.includes(value)
    return <Select value={value} aria-label={label} onChange={event => onChange(event.target.value)}>
      <option value="">Select</option>
      {column.options.map(option => <option key={option} value={option}>{option}</option>)}
      {value && !known && <option value={value}>{value}</option>}
    </Select>
  }
  if (column.kind === 'date') {
    if (passport && !boxed) {
      return <DatePicker compact numericMonth className="td-passport-date" value={value} onChange={onChange} aria-label={label}
        placeholder={'\u2014'} data-cell={at} data-col={at.split(':')[1]} />
    }
    return <input type="date" className={className} aria-label={label} data-cell={at} data-col={at.split(':')[1]} value={value}
      onChange={(event: ChangeEvent<HTMLInputElement>) => onChange(event.target.value)} onFocus={onFocus} onKeyDown={onKeyDown} />
  }
  if (column.kind === 'number') {
    return <input type="text" inputMode="decimal" autoComplete="off" className={className} aria-label={label} data-cell={at} data-col={at.split(':')[1]}
      maxLength={CELL_LIMIT.number} value={typing ? value : formatNumber(value)} onChange={event => onChange(numberText(event.target.value))}
      onFocus={event => { setTyping(true); onFocus?.(event) }} onBlur={() => setTyping(false)} onKeyDown={onKeyDown} />
  }
  return <AutoTextarea autoGrow={!passport || boxed || !nativeCellSizing} rows={rows} minRows={rows} maxRows={boxed ? 12 : 0} maxLength={CELL_LIMIT[column.kind]} spellCheck={false} className={className}
    aria-label={label} data-cell={at} data-col={at.split(':')[1]} value={value} onChange={event => onChange(event.target.value)} onFocus={onFocus} onKeyDown={onKeyDown} />
}
