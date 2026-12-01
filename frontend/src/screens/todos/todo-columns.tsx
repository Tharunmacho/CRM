import { useState } from 'react'
import { AlertCircle, ArrowDown, ArrowUp, Plus, Trash2 } from 'lucide-react'
import { Dialog } from '@/shared/ui/overlay'
import { Button, IconButton, Input, Select } from '@/shared/ui/primitives'
import { SuggestInput } from '@/shared/ui/suggest-input'
import { KINDS, NAME_LIMIT, OPTIONS_MAX, OPTION_LIMIT, kindLabel, type ColumnKind, type SectionInfo, type SheetColumn } from './sheet-model'

/** One row of the manager: an existing column (with `column`) or one added in this session. Nothing is saved until "Save". */
export interface ColumnItem { uid: string; column?: SheetColumn; name: string; kind: ColumnKind; options: string[] }

const message = (failure: unknown) => (failure instanceof Error ? failure.message : 'The columns could not be saved. Try again.')
const sameOptions = (a: string[], b: string[]) => a.length === b.length && a.every((option, index) => option === b[index])

/** What Save has to do, compared with the columns as they are now. */
export function columnPlan(original: SheetColumn[], items: ColumnItem[]) {
  const kept = new Set(items.flatMap(item => (item.column ? [item.column.id] : [])))
  const removed = original.filter(column => !kept.has(column.id))
  const changed = items.some(item => !item.column || item.name.trim() !== item.column.name || (item.kind === 'dropdown' && !sameOptions(item.options.map(o => o.trim()).filter(Boolean), item.column.options)))
  const reordered = items.map(item => item.column?.id ?? '').join() !== original.filter(column => kept.has(column.id)).map(column => column.id).join() || items.some(item => !item.column)
  return { removed, changed: changed || removed.length > 0 || reordered }
}

/**
 * "Customise columns": ONE card for the whole box, in the Job requirements form's look. A numbered list of the box's columns (name, type, up / down,
 * a red trash that asks first), a dropdown column's options as small rows with "+ Add option", a dashed "+ Add column" under the list and a preview of
 * the sheet's heading row. Changes are applied together when Save is pressed; Cancel drops them. Nothing is preset: the list starts as the box has it.
 */
export function ColumnsManager({ info, columns, catalog, onSave, onClose }: {
  info: SectionInfo
  columns: SheetColumn[]
  catalog: string[]
  onSave: (items: ColumnItem[], removed: SheetColumn[]) => Promise<void>
  onClose: () => void
}) {
  const [items, setItems] = useState<ColumnItem[]>(() => columns.map(column => ({ uid: column.id, column, name: column.name, kind: column.kind, options: [...column.options] })))
  const [asking, setAsking] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [counter, setCounter] = useState(0)
  const change = (uid: string, patch: Partial<ColumnItem>) => setItems(list => list.map(item => (item.uid === uid ? { ...item, ...patch } : item)))
  const move = (index: number, step: -1 | 1) => setItems(list => {
    const next = [...list]
    next.splice(index + step, 0, next.splice(index, 1)[0])
    return next
  })
  const drop = (uid: string) => { setItems(list => list.filter(item => item.uid !== uid)); setAsking('') }
  const add = () => {
    setItems(list => [...list, { uid: `new-${counter}`, name: '', kind: 'text', options: ['', ''] }])
    setCounter(value => value + 1)
    window.setTimeout(() => document.querySelector<HTMLInputElement>(`[data-colname="${items.length}"]`)?.focus(), 30)
  }

  function problem(): string {
    const seen = new Set<string>()
    for (const [index, item] of items.entries()) {
      const name = item.name.trim()
      if (!name) return `Column ${index + 1} needs a name.`
      if (seen.has(name.toLowerCase())) return `Two columns are named ${name}.`
      seen.add(name.toLowerCase())
      if (item.kind === 'dropdown' && !item.options.some(option => option.trim())) return `${name}: add at least one option to the dropdown.`
    }
    return ''
  }

  async function save() {
    const found = problem()
    if (found) { setError(found); return }
    const { removed, changed } = columnPlan(columns, items)
    if (!changed) { onClose(); return }
    setBusy(true)
    setError('')
    try { await onSave(items.map(item => ({ ...item, name: item.name.trim(), options: item.options.map(o => o.trim()).filter(Boolean) })), removed); onClose() }
    catch (failure) { setError(message(failure)); setBusy(false) }
  }

  return <Dialog open onClose={onClose} width="lg" title={`Customise columns: ${info.label}`}
    footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button variant="primary" onClick={() => void save()} disabled={busy}>Save</Button></>}>
    <div className="td-colform jrf">
      <section className="jrf-section" aria-label="Columns">
        <header className="jrf-band"><span className="jrf-band-no" aria-hidden="true">{items.length}</span><h3>Columns</h3></header>
        <div className="jrf-box">
          <div className="jrf-head td-colrow" aria-hidden="true"><span>S.No</span><span>Column name</span><span>Type</span><span>Order</span><span className="jrf-h-rm">Delete</span></div>
          {items.map((item, index) => <div key={item.uid} className="td-colitem">
            <div className="jrf-row td-colrow" role="group" aria-label={`Column ${index + 1}`}>
              <span className="jrf-no">{index + 1}</span>
              <div className="jrf-cell" data-area="name">
                <span className="jrf-m" aria-hidden="true">Column name</span>
                <SuggestInput value={item.name} options={catalog} maxLength={NAME_LIMIT} placeholder="e.g. Client, Amount, Due date" aria-label={`Column ${index + 1} name`}
                  data-colname={index} onChange={name => change(item.uid, { name })} />
              </div>
              <div className="jrf-cell" data-area="type">
                <span className="jrf-m" aria-hidden="true">Type</span>
                {item.column
                  ? <Input value={kindLabel(item.kind)} readOnly aria-label={`Column ${index + 1} type (fixed once the column is made)`} />
                  : <Select value={item.kind} aria-label={`Column ${index + 1} type`} onChange={event => change(item.uid, { kind: event.target.value as ColumnKind })}>
                    {KINDS.map(kind => <option key={kind.key} value={kind.key}>{kind.label}</option>)}
                  </Select>}
              </div>
              <div className="td-colmove" data-area="move">
                <IconButton label={`Move column ${index + 1} up`} className="td-colmove-btn" disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp className="h-4 w-4" aria-hidden="true" /></IconButton>
                <IconButton label={`Move column ${index + 1} down`} className="td-colmove-btn" disabled={index === items.length - 1} onClick={() => move(index, 1)}><ArrowDown className="h-4 w-4" aria-hidden="true" /></IconButton>
              </div>
              <IconButton label={`Delete column ${index + 1}${item.name.trim() ? `, ${item.name.trim()}` : ''}`} className="jrf-rm" onClick={() => (item.column ? setAsking(item.uid) : drop(item.uid))}><Trash2 className="h-4 w-4" aria-hidden="true" /></IconButton>
            </div>
            {asking === item.uid && <div className="td-confirm td-colconfirm" role="alertdialog" aria-label={`Confirm delete of column ${index + 1}`}>
              <span>Delete this column? What was written in it stays stored, only hidden.</span>
              <Button size="sm" variant="danger" autoFocus onClick={() => drop(item.uid)}>Yes, delete column</Button>
              <Button size="sm" onClick={() => setAsking('')}>Keep it</Button>
            </div>}
            {item.kind === 'dropdown' && <div className="td-colopts" role="group" aria-label={`Options of column ${index + 1}`}>
              {item.options.map((option, at) => <div key={at} className="td-colopt">
                <span aria-hidden="true">{at + 1}</span>
                <Input value={option} maxLength={OPTION_LIMIT} placeholder="e.g. Cash" aria-label={`Column ${index + 1}, option ${at + 1}`} data-opt={`${index}:${at}`}
                  onChange={event => change(item.uid, { options: item.options.map((o, i) => (i === at ? event.target.value : o)) })} />
                <IconButton label={`Remove option ${at + 1} of column ${index + 1}`} className="jrf-rm" onClick={() => change(item.uid, { options: item.options.filter((_, i) => i !== at) })}><Trash2 className="h-4 w-4" aria-hidden="true" /></IconButton>
              </div>)}
              <Button size="sm" className="jrf-add" icon={<Plus />} disabled={item.options.length >= OPTIONS_MAX}
                onClick={() => { change(item.uid, { options: [...item.options, ''] }); window.setTimeout(() => document.querySelector<HTMLInputElement>(`[data-opt="${index}:${item.options.length}"]`)?.focus(), 30) }}>Add option</Button>
            </div>}
          </div>)}
          {items.length === 0 && <p className="td-colnote td-colnone">No columns yet. Add the first one below.</p>}
          <div className="jrf-actions"><Button size="sm" className="jrf-add" icon={<Plus />} onClick={add}>Add column</Button></div>
        </div>
      </section>
      <div className="td-colpreview" aria-label="The heading row of the sheet" role="img">
        <b>S.No</b>{items.map(item => <b key={item.uid}>{item.name.trim() || '…'}</b>)}<b>Status</b><b>Actions</b>
      </div>
      {error && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{error}</p>}
    </div>
  </Dialog>
}
