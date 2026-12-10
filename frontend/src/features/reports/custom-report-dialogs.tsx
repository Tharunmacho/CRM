import { useId, useState, type ReactNode } from 'react'
import { ArrowDown, ArrowUp, Plus } from 'lucide-react'
import { Dialog } from '@/shared/ui/overlay'
import { Button, Field, IconButton, Input, Select, Textarea } from '@/shared/ui/primitives'
import { customReportsApi, entryPatch, type CustomColumn, type CustomEntry, type CustomPage, type EntryDraft, type EntryStatus } from './custom-reports-api'

function SaveDialog({ title, onClose, onSave, children }: {
  title: string
  onClose: () => void
  onSave: () => Promise<void>
  children: ReactNode
}) {
  const formId = useId()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  async function save() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await onSave()
      onClose()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save. Try again.')
    } finally {
      setBusy(false)
    }
  }

  return <Dialog open title={title} onClose={() => { if (!busy) onClose() }} footer={<>
    <Button onClick={onClose} disabled={busy}>Cancel</Button>
    <Button variant="primary" type="submit" form={formId} disabled={busy}>{busy ? 'Saving…' : 'Save'}</Button>
  </>}>
    <form id={formId} onSubmit={event => { event.preventDefault(); void save() }}>
      <fieldset className="grid min-w-0 gap-4" disabled={busy}>{children}</fieldset>
      {error && <p className="ui-field-error mt-3" role="alert">{error}</p>}
    </form>
  </Dialog>
}

export function PageTitleDialog({ page, onSaved, onClose }: {
  page?: CustomPage
  onSaved: (page: CustomPage) => void
  onClose: () => void
}) {
  const [title, setTitle] = useState(page?.title ?? '')
  return <SaveDialog title={page ? 'Rename page' : 'New report page'} onClose={onClose} onSave={async () => {
    const clean = title.trim()
    if (!clean) throw new Error('Enter a page name.')
    onSaved(page ? await customReportsApi.update(page.id, { title: clean }) : await customReportsApi.create(clean))
  }}>
    <Field label="Page name" required><Input value={title} maxLength={120} onChange={event => setTitle(event.target.value)} required autoFocus /></Field>
  </SaveDialog>
}

export function ReportColumnsDialog({ page, onSaved, onClose }: {
  page: CustomPage
  onSaved: (page: CustomPage) => void
  onClose: () => void
}) {
  const [columns, setColumns] = useState(page.columns)

  function move(index: number, step: number) {
    setColumns(current => {
      const next = [...current]
      const [column] = next.splice(index, 1)
      next.splice(index + step, 0, column)
      return next
    })
  }

  function rename(column: CustomColumn, name: string) {
    setColumns(current => current.map(item => item.id === column.id ? { ...item, name } : item))
  }

  return <SaveDialog title="Edit columns" onClose={onClose} onSave={async () => {
    const next = columns.map(column => ({ ...column, name: column.name.trim() }))
    if (next.some(column => !column.name)) throw new Error('Enter a name for every column.')
    onSaved(await customReportsApi.update(page.id, { columns: next }))
  }}>
    {columns.map((column, index) => <div key={column.id} className="flex items-end gap-2">
      <Field label={`Column ${index + 1}`} className="min-w-0 flex-1" required>
        <Input value={column.name} maxLength={80} onChange={event => rename(column, event.target.value)} required autoFocus={!column.name} />
      </Field>
      <IconButton label={`Move column ${index + 1} up`} disabled={index === 0} onClick={() => move(index, -1)}><ArrowUp size={16} /></IconButton>
      <IconButton label={`Move column ${index + 1} down`} disabled={index === columns.length - 1} onClick={() => move(index, 1)}><ArrowDown size={16} /></IconButton>
    </div>)}
    <div><Button icon={<Plus />} disabled={columns.length >= 30} onClick={() => setColumns(current => [...current, { id: crypto.randomUUID(), name: '' }])}>Add column</Button></div>
  </SaveDialog>
}

export function ReportEntryDialog({ page, entry, onSaved, onClose }: {
  page: CustomPage
  entry?: CustomEntry
  onSaved: () => void
  onClose: () => void
}) {
  const [cells, setCells] = useState<Record<string, string>>(entry?.cells ?? {})
  const [status, setStatus] = useState<EntryStatus>(entry?.status ?? 'pending')
  return <SaveDialog title={entry ? 'Edit entry' : 'Add entry'} onClose={onClose} onSave={async () => {
    const draft: EntryDraft = { cells: Object.fromEntries(page.columns.map(({ id }) => [id, cells[id] ?? ''])), status }
    if (entry) {
      const patch = entryPatch(entry, draft)
      if (!patch.cells && !patch.status) return
      await customReportsApi.editEntry(page.id, entry.id, patch)
    } else {
      if (!Object.values(draft.cells).some(value => value.trim())) throw new Error('Enter work details in at least one column.')
      await customReportsApi.addEntry(page.id, draft)
    }
    onSaved()
  }}>
    {page.columns.map((column, index) => <Field key={column.id} label={column.name}>
      <Textarea value={cells[column.id] ?? ''} maxLength={4000} onChange={event => setCells(current => ({ ...current, [column.id]: event.target.value }))} rows={2} autoFocus={index === 0} />
    </Field>)}
    <Field label="Status">
      <Select value={status} onChange={event => setStatus(event.target.value as EntryStatus)}>
        <option value="pending">Pending</option>
        <option value="completed">Completed</option>
      </Select>
    </Field>
  </SaveDialog>
}
