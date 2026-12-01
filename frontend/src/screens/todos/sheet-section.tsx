import { useRef, type FocusEvent, type KeyboardEvent } from 'react'
import { Plus } from 'lucide-react'
import { Button } from '@/shared/ui/primitives'
import { EntryRow, type EntryHandlers } from './entry-row'
import { WORDS, cellId, enterAction, isBlank, tally, type CellPosition, type DraftRow, type SectionInfo, type SectionKey } from './sheet-model'

export interface SectionHandlers extends Omit<EntryHandlers, 'onModule'> {
  /** One more row at the end of the section, the cursor goes into `column` of it. */
  onAdd: (section: SectionKey, column?: number) => void
  onJump: (target: CellPosition) => void
}

interface Props extends SectionHandlers {
  info: SectionInfo
  index: number
  rows: DraftRow[]
  counts: Record<SectionKey, number>
  errors: Record<string, string>
  timeZone: string
}

export const sectionDomId = (key: SectionKey) => `td-section-${key}`

/** On a phone the on-screen keyboard covers the lower half of the screen: bring the box being typed into the middle. */
export function keepVisible(event: FocusEvent<HTMLTextAreaElement>) {
  if (typeof window === 'undefined' || !window.matchMedia('(max-width: 900px)').matches) return
  const box = event.currentTarget
  window.setTimeout(() => { if (document.activeElement === box) box.scrollIntoView({ block: 'center', behavior: 'smooth' }) }, 300)
}

/** The header line of the grid: S.No | Activity | Client / Vendor | Purpose / Task | To Whom to Contact | Remarks | Status | Actions. */
export function EntryHead({ clientLabel = 'Client / Vendor', withModule = false }: { clientLabel?: string; withModule?: boolean }) {
  return <div className={'jrf-head jrf-todo' + (withModule ? ' has-module' : '')} aria-hidden="true">
    <span>S.No</span>{withModule && <span>Module</span>}<span>Activity</span><span>{clientLabel}</span><span>Purpose / Task</span><span>To Whom to Contact</span><span>Remarks</span><span>Status</span>
    <span className="jrf-h-rm">Actions</span>
  </div>
}

/** One of the six modules as a card of the Job requirements form's kind: numbered band, light header line, form lines, a dashed Add entry button. */
export function SectionTable({ info, index, rows, counts, errors, timeZone, ...on }: Props) {
  const idle = useRef(new Map<string, number>())
  const sums = tally(rows)
  const words = WORDS[info.key]

  function typed(key: string, cell: Parameters<SectionHandlers['onCell']>[1], value: string) {
    on.onCell(key, cell, value)
    window.clearTimeout(idle.current.get(key))
    idle.current.set(key, window.setTimeout(() => on.onSave(key), 1800))
  }

  function keys(event: KeyboardEvent<HTMLTextAreaElement>, rowIndex: number, column: number, row: DraftRow) {
    if (event.key !== 'Enter' || event.shiftKey || event.altKey || event.nativeEvent.isComposing) return
    event.preventDefault() // Enter goes down a line like a spreadsheet; Shift+Enter writes a new line inside the box
    const action = enterAction({ section: info.key, row: rowIndex, column }, counts, !isBlank(row.values))
    if (action?.kind === 'add') on.onAdd(action.section, action.column)
    else if (action?.kind === 'move') on.onJump(action.target)
    else event.currentTarget.blur()
  }

  return <section className="jrf-section td-section" id={sectionDomId(info.key)} aria-labelledby={`td-sec-${info.key}`}>
    <header className="jrf-band">
      <span className="jrf-band-no" aria-hidden="true">{index + 1}</span>
      <h3 id={`td-sec-${info.key}`}>{info.label}</h3>
      {sums.total > 0 && <span className="td-section-count">{sums.pending} pending · {sums.completed} done</span>}
    </header>
    <div className="jrf-box">
      <EntryHead clientLabel={words.client} />
      {rows.map((row, rowIndex) => <EntryRow key={row.key} row={row} number={rowIndex + 1} where={info.label} timeZone={timeZone} error={errors[row.key]}
        placeholders={row.id === null} onFocusBox={keepVisible}
        cellProps={column => ({ 'data-cell': cellId({ section: info.key, row: rowIndex, column }), 'data-col': String(column) })}
        onKeyDown={(event, column) => keys(event, rowIndex, column, row)}
        onCell={typed} onActivity={on.onActivity} onStatus={on.onStatus} onSave={on.onSave} onRemove={on.onRemove} />)}
      <div className="jrf-actions">
        <Button size="sm" className="jrf-add" icon={<Plus />} onClick={() => on.onAdd(info.key)}>{rows.length === 1 && rows[0].id === null ? 'Add your first entry' : 'Add entry'}</Button>
      </div>
    </div>
  </section>
}
