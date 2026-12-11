import { useState, type ReactNode } from 'react'
import { AlertCircle, ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from 'lucide-react'
import { Dialog } from '@/shared/ui/overlay'
import { Button, IconButton, Input, Select } from '@/shared/ui/primitives'
import { SuggestInput } from '@/shared/ui/suggest-input'
import { KINDS, NAME_LIMIT, OPTIONS_MAX, OPTION_LIMIT, kindLabel, type ColumnKind, type SectionInfo, type SheetColumn } from './sheet-model'

/** One row of the manager: an existing column (with `column`) or one added in this session. Nothing is saved until "Save". */
export interface ColumnItem { uid: string; column?: SheetColumn; name: string; kind: ColumnKind; options: string[]; /** A deleted column of this name whose old values the person chose to bring back. */ restoreId?: string }
export interface DeletedColumn { id: string; section: string; name: string; kind: ColumnKind }

/** The items of a box's columns as they are now (what the manager starts from, and what a save keeps). */
export const toItems = (columns: SheetColumn[]): ColumnItem[] => columns.map(column => ({ uid: column.id, column, name: column.name, kind: column.kind, options: [...column.options] }))

/** The compact group in the last heading cell, Admin/MD only: add a column, edit the columns, delete a column. */
export function ColumnActions({ onAdd, onEdit, onDelete }: { onAdd: () => void; onEdit: () => void; onDelete: () => void }) {
  return <span className="td-thtools">
    <IconButton label="Add column" className="td-thtool" onClick={onAdd}><Plus className="h-3.5 w-3.5" aria-hidden="true" /></IconButton>
    <IconButton label="Edit columns" className="td-thtool" onClick={onEdit}><Pencil className="h-3.5 w-3.5" aria-hidden="true" /></IconButton>
    <IconButton label="Delete column" className="td-thtool" onClick={onDelete}><Trash2 className="h-3.5 w-3.5" aria-hidden="true" /></IconButton>
  </span>
}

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
export function ColumnsManager({ info, columns, mode, catalog, deleted, onSave, onClose, optionsPanel, previewLead = [], previewTail = ['Status', 'Actions'], extraChanged = false }: {
  info: SectionInfo
  columns: SheetColumn[]
  /** add: only the new columns are listed (an empty one to start); edit: every column, to rename, re-type options and reorder. */
  mode: 'add' | 'edit'
  catalog: string[]
  /** Deleted columns of every box: a new column with the same name and type in this box may bring the old values back, when the person says so. */
  deleted: DeletedColumn[]
  onSave: (items: ColumnItem[], removed: SheetColumn[]) => Promise<void>
  optionsPanel?: ReactNode
  /** Fixed headings between S.No and the columns in the preview (none in To Do). */
  previewLead?: readonly string[]
  previewTail?: readonly string[]
  extraChanged?: boolean
  onClose: () => void
}) {
  const adding = mode === 'add'
  const [items, setItems] = useState<ColumnItem[]>(() => (adding ? [{ uid: 'new-first', name: '', kind: 'text', options: ['', ''] }] : toItems(columns)))
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [counter, setCounter] = useState(0)
  const [asking, setAsking] = useState('')
  const [restoring, setRestoring] = useState<{ uid: string; name: string; id: string }[] | null>(null)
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

  /** `restore`: uids of the new columns that bring their old values back. */
  async function commit(restore: Record<string, string>) {
    const { removed, changed } = columnPlan(adding ? [] : columns, items)
    if (!changed && !extraChanged) { onClose(); return }
    setBusy(true)
    setError('')
    setRestoring(null)
    try { await onSave(items.map(item => ({ ...item, name: item.name.trim(), options: item.options.map(o => o.trim()).filter(Boolean), restoreId: restore[item.uid] })), removed); onClose() }
    catch (failure) { setError(message(failure)); setBusy(false) }
  }

  function save() {
    const found = problem()
    if (found) { setError(found); return }
    // a new column named like a deleted one (same type) starts EMPTY unless the person confirms bringing the old values back
    const matches = items.filter(item => !item.column).flatMap(item => {
      const old = deleted.find(entry => entry.section === info.key && entry.kind === item.kind && entry.name.toLowerCase() === item.name.trim().toLowerCase())
      return old ? [{ uid: item.uid, name: item.name.trim(), id: old.id }] : []
    })
    if (matches.length) { setRestoring(matches); return }
    void commit({})
  }

  return <Dialog open onClose={onClose} width="lg" title={adding ? `Add column to ${info.label}` : `Edit columns: ${info.label}`}
    footer={<><Button onClick={onClose} disabled={busy}>Cancel</Button><Button variant="primary" onClick={save} disabled={busy || !!restoring}>{adding ? 'Add' : 'Save'}</Button></>}>
    <div className="td-colform jrf">
      <section className="jrf-section" aria-label="Columns">
        <header className="jrf-band"><span className="jrf-band-no" aria-hidden="true">{items.length}</span><h3>{adding ? 'New columns' : 'Columns'}</h3></header>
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
          {items.length === 0 && <p className="td-colnote td-colnone">Nothing to add.</p>}
          <div className="jrf-actions"><Button size="sm" className="jrf-add" icon={<Plus />} onClick={add}>{adding ? 'Add another column' : 'Add column'}</Button></div>
        </div>
      </section>
      {optionsPanel}
      {!adding && <div className="td-colpreview" aria-label="The heading row of the sheet" role="img">
        <b>S.No</b>{previewLead.map(label => <b key={label}>{label}</b>)}{items.map(item => <b key={item.uid}>{item.name.trim() || '…'}</b>)}{previewTail.map(label => <b key={label}>{label}</b>)}
      </div>}
      {restoring && <div className="td-confirm td-colconfirm" role="alertdialog" aria-label="Restore previous values?">
        <span>{restoring.map(item => `“${item.name}`).join(', ')}” was deleted earlier. Restore its previous values?</span>
        <Button size="sm" variant="primary" autoFocus onClick={() => void commit(Object.fromEntries(restoring.map(item => [item.uid, item.id])))}>Yes, restore previous values</Button>
        <Button size="sm" onClick={() => void commit({})}>No, start empty</Button>
      </div>}
      {error && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{error}</p>}
    </div>
  </Dialog>
}

/** "Delete column": the box's columns with a trash button each; a click asks first, and deleting hides the column (its values stay stored). */
export function DeleteColumnsDialog({ info, columns, onDelete, onClose }: {
  info: SectionInfo
  columns: SheetColumn[]
  onDelete: (column: SheetColumn) => Promise<void>
  onClose: () => void
}) {
  const [asking, setAsking] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  async function remove(column: SheetColumn) {
    setBusy(true)
    setError('')
    try { await onDelete(column); setAsking('') } catch (failure) { setError(message(failure)) } finally { setBusy(false) }
  }
  return <Dialog open onClose={onClose} width="md" title={`Delete column in ${info.label}`} footer={<Button onClick={onClose}>Close</Button>}>
    <div className="td-colform jrf">
      {columns.length === 0 ? <p className="td-colnote td-colnone">No columns left.</p>
        : <section className="jrf-section" aria-label="Columns">
          <header className="jrf-band"><span className="jrf-band-no" aria-hidden="true">{columns.length}</span><h3>Columns</h3></header>
          <div className="jrf-box">
            {columns.map((column, index) => <div key={column.id} className="td-colitem">
              <div className="jrf-row td-coldel" role="group" aria-label={`Column ${index + 1}: ${column.name}`}>
                <span className="jrf-no">{index + 1}</span>
                <span className="td-coldel-name">{column.name}<small>{kindLabel(column.kind)}</small></span>
                <IconButton label={`Delete column ${column.name}`} className="jrf-rm" disabled={busy} onClick={() => setAsking(column.id)}><Trash2 className="h-4 w-4" aria-hidden="true" /></IconButton>
              </div>
              {asking === column.id && <div className="td-confirm td-colconfirm" role="alertdialog" aria-label={`Confirm delete of column ${column.name}`}>
                <span>Delete this column? What was written in it stays stored, only hidden.</span>
                <Button size="sm" variant="danger" autoFocus disabled={busy} onClick={() => void remove(column)}>Yes, delete column</Button>
                <Button size="sm" onClick={() => setAsking('')}>Keep it</Button>
              </div>}
            </div>)}
          </div>
        </section>}
      {error && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{error}</p>}
    </div>
  </Dialog>
}
