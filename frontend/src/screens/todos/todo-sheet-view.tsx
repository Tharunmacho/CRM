import { useCallback, useRef, type KeyboardEvent, type ReactNode } from 'react'
import { AlertCircle, ArrowLeft, Loader2, Plus } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { Button } from '@/shared/ui/primitives'
import { COLUMNS, SECTIONS, dayText, enterAction, isBlank, rowsOf, type DraftRow, type SectionKey } from './sheet-model'
import { TodoRow } from './todo-row'
import { useSheet } from './use-sheet'

interface Props {
  box: SectionKey
  date: string
  /** Whose sheet (empty = the signed-in person's own). */
  person: string
  timeZone: string
  onBox: (box: SectionKey) => void
  onBack: () => void
  /** The day and employee controls, drawn under the header. */
  toolbar: ReactNode
}

/** One module opened as an Excel-like sheet: header (back, title, the six hop pills), the day controls, then ONE table to write in. */
export function TodoSheetView({ box, date, person, timeZone, onBox, onBack, toolbar }: Props) {
  const sheet = useSheet(date, person || undefined)
  const info = SECTIONS.find(section => section.key === box) ?? SECTIONS[0]
  const rows = rowsOf(sheet.rows, info.key)
  const failed = Object.keys(sheet.errors).length
  const idle = useRef(new Map<string, number>())

  /* Enter moves to the cell below, a new row takes the cursor; a row is saved when its cell loses focus or the typing pauses. */
  const focus = useCallback((selector: string) => {
    window.requestAnimationFrame(() => window.requestAnimationFrame(() => document.querySelector<HTMLTextAreaElement>(selector)?.focus()))
  }, [])
  const add = useCallback((column = 0) => {
    focus(`[data-row="${sheet.addRow(info.key)}"] [data-col="${column}"]`)
  }, [focus, info.key, sheet])

  function typed(key: string, cell: Parameters<typeof sheet.setCell>[1], value: string) {
    sheet.setCell(key, cell, value)
    window.clearTimeout(idle.current.get(key))
    idle.current.set(key, window.setTimeout(() => void sheet.save(key), 1800))
  }

  function keys(event: KeyboardEvent<HTMLTextAreaElement>, rowIndex: number, column: number, row: DraftRow) {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return
    event.preventDefault() // Enter goes down a line like a spreadsheet; Shift+Enter writes a new line inside the cell
    const action = enterAction({ row: rowIndex, column }, rows.length, !isBlank(row.values))
    if (action?.kind === 'add') add(action.column)
    else if (action?.kind === 'move') focus(`[data-cell="${action.target.row}:${action.target.column}"]`)
    else event.currentTarget.blur()
  }

  return <div className="td-sheet" aria-busy={sheet.loading}>
    <header className="td-head">
      <button type="button" className="td-back" onClick={onBack} aria-label="Back to the six boxes" title="Back (Esc)"><ArrowLeft size={20} aria-hidden="true" /></button>
      <h2>{info.label}</h2>
      <div className={cn('td-save', failed && 'is-error')} role="status" aria-live="polite">
        {failed ? <><AlertCircle size={14} aria-hidden="true" />{failed} {failed === 1 ? 'row' : 'rows'} not saved
          <button type="button" onClick={() => void sheet.saveAll()}>Try again</button></>
          : sheet.saving || sheet.dirty ? <><Loader2 size={14} className="animate-spin" aria-hidden="true" />Saving…</>
          : <span className="td-sr">Saved</span>}
      </div>
      <nav className="td-hop" aria-label="Go to another box">
        {SECTIONS.map((section, index) => <button key={section.key} type="button" aria-label={section.label} title={section.label}
          aria-current={section.key === info.key ? 'page' : undefined} onClick={() => section.key !== info.key && onBox(section.key)}>{index + 1}</button>)}
      </nav>
    </header>

    {toolbar}

    {sheet.loadError && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{sheet.loadError} <button type="button" onClick={() => void sheet.reload()}>Try again</button></p>}

    <div className={cn('td-gridwrap', sheet.loading && 'is-loading')}>
      <table className="td-grid" aria-label={`${info.label}, ${dayText(date)}`}>
        <colgroup><col className="td-c-no" /><col className="td-c-act" /><col className="td-c-client" /><col className="td-c-purpose" /><col className="td-c-contact" /><col className="td-c-remarks" /><col className="td-c-status" /><col className="td-c-do" /></colgroup>
        <thead><tr>
          <th scope="col">S.No</th><th scope="col">Activity</th>
          {COLUMNS.map(column => <th scope="col" key={column.key}>{column.label}</th>)}
          <th scope="col">Status</th><th scope="col">Actions</th>
        </tr></thead>
        <tbody>
          {rows.map((row, rowIndex) => <TodoRow key={row.key} info={info} row={row} number={rowIndex + 1} timeZone={timeZone} error={sheet.errors[row.key]}
            onKeyDown={(event, column) => keys(event, rowIndex, column, row)} onCell={typed} onActivity={sheet.setActivity} onStatus={sheet.setStatus}
            onSave={key => void sheet.save(key)} onRemove={key => void sheet.removeRow(key)} />)}
        </tbody>
      </table>
    </div>
    <Button className="td-add" icon={<Plus />} onClick={() => add()}>Add entry</Button>
  </div>
}
