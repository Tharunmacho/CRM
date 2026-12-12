import { useEffect, useMemo, useState } from 'react'
import { ChevronDown, ChevronRight, FileText, Trash2, X } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { compareStaffOrder } from '@/shared/model/staff-order'
import { useStore } from '@/shared/state/crm-store'
import { Panel } from '@/shared/ui/display'
import { Button } from '@/shared/ui/primitives'
import { DeleteReportDialog } from './custom-report-dialogs'
import { CustomReportSheet, type PersonPicker } from './custom-report-sheet'
import { customReportsApi, reportEntries, type CustomPage, type PersonalSheet, type SheetPerson } from './custom-reports-api'

import '@/styles/job-requirement-form.css'
import '@/styles/todo-sheet.css'

const TITLE = 'Custom report'

function ReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm text-ink">
    <p>{message}</p><Button size="sm" onClick={onRetry}>Try again</Button>
  </div>
}

const failureText = (failure: unknown, fallback: string) => failure instanceof Error ? failure.message : fallback

/**
 * Reports → Custom Reports: each person has ONE custom report of their own. They make its columns and type its rows (the To Do sheet's
 * way). An Admin/MD also picks any person in the Person select and has every access to that person's sheet (columns, entries, Excel), as its owner has. Pages made before
 * this (several per person) are kept read-only under "Earlier pages".
 */
export default function CustomReports() {
  const store = useStore()
  const me = store.me
  const timeZone = store.agencyTimezone || 'Asia/Kolkata'
  const [person, setPerson] = useState(me.id)
  /** The sheet read last, with the person it was read for (an Admin/MD may already have picked someone else). */
  const [loaded, setLoaded] = useState<{ person: string; sheet: PersonalSheet } | null>(null)
  const [error, setError] = useState('')
  const [revision, setRevision] = useState(0)

  useEffect(() => {
    const controller = new AbortController()
    setError('')
    customReportsApi.sheet(person === me.id ? undefined : person, controller.signal).then(result => {
      if (!controller.signal.aborted) setLoaded({ person, sheet: result })
    }).catch(failure => {
      if (!controller.signal.aborted) setError(failureText(failure, 'Could not load the custom report.'))
    })
    return () => controller.abort()
  }, [me.id, person, revision])

  const sheet = loaded?.person === person ? loaded.sheet : null
  const sheetId = sheet?.id ?? null
  const entries = useMemo(() => reportEntries(sheetId), [sheetId])
  const own = sheet?.canDesign ?? false
  const people: SheetPerson[] = (sheet ?? loaded?.sheet)?.people ?? []
  // only an Admin/MD is sent anyone but themselves, so only they get the Person select
  const picker: PersonPicker | undefined = people.some(entry => entry.id !== me.id) ? {
    options: [...people.some(entry => entry.id === me.id) ? [] : [{ id: me.id, name: me.name, role: me.role }], ...people].sort(compareStaffOrder),
    value: person,
    onChange: setPerson,
  } : undefined

  return <div className="grid min-w-0 gap-4">
    {sheet ? <CustomReportSheet key={`${person}:${sheetId ?? 'none'}`} title={TITLE}
      subtitle={person === me.id ? undefined : sheet.ownerName || people.find(entry => entry.id === person)?.name} columns={sheet.columns} showUpdated={sheet.displayFields?.includes('updatedAt') ?? false}
      timeZone={timeZone} store={entries} people={picker} emptyNote="No entries yet"
      design={own && sheetId ? { page: { ...sheet, id: sheetId }, onSaved: saved => setLoaded(current => current && { ...current, sheet: { ...current.sheet, ...saved } }) } : undefined} />
      : <Panel flush className="self-start">
        {error ? <ReadError message={error} onRetry={() => setRevision(value => value + 1)} />
          : <p role="status" className="p-4 text-sm text-ink-500">Loading the custom report…</p>}
        {error && person !== me.id && <div className="px-4 pb-3"><Button size="sm" onClick={() => setPerson(me.id)}>Back to my custom report</Button></div>}
      </Panel>}
    <EarlierPages meId={me.id} showOwner={!!picker} timeZone={timeZone} />
  </div>
}

/** The pages made before each person had one sheet: a collapsed list; one opens read-only with its own columns and Excel; its owner may delete it. */
function EarlierPages({ meId, showOwner, timeZone }: { meId: string; showOwner: boolean; timeZone: string }) {
  const [pages, setPages] = useState<CustomPage[]>([])
  const [open, setOpen] = useState(false)
  const [openId, setOpenId] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    customReportsApi.list(undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setPages(result)
    }).catch(() => { /* the earlier pages are extra: the sheet above still works without them */ })
    return () => controller.abort()
  }, [])

  if (!pages.length) return null
  const opened = pages.find(page => page.id === openId)
  return <Panel className="min-w-0">
    <button type="button" aria-expanded={open} onClick={() => setOpen(value => !value)}
      className="flex w-full items-center gap-2 text-left text-base font-semibold text-ink">
      {open ? <ChevronDown size={18} aria-hidden="true" /> : <ChevronRight size={18} aria-hidden="true" />}
      Earlier pages ({pages.length})
    </button>
    {open && <div className="mt-3 grid min-w-0 gap-4">
      <p className="text-sm text-ink-500">Pages made before each person had one custom report. They are kept to read and download; nothing new is added to them.</p>
      <ul className="grid gap-1" aria-label="Earlier pages">
        {pages.map(page => <li key={page.id}>
          <button type="button" aria-current={page.id === openId ? 'page' : undefined} onClick={() => setOpenId(page.id === openId ? '' : page.id)}
            className={cn('flex w-full items-start gap-2 rounded-control px-3 py-2 text-left hover:bg-field', page.id === openId && 'bg-field')}>
            <FileText size={16} className="mt-0.5 shrink-0 text-ink-500" aria-hidden="true" />
            <span className="min-w-0 break-words text-sm font-medium text-ink">
              {page.title}
              {showOwner && <span className="block text-xs font-normal text-ink-500">{page.ownerName}</span>}
            </span>
          </button>
        </li>)}
      </ul>
      {opened && <EarlierPage key={opened.id} page={opened} timeZone={timeZone} showOwner={showOwner} deletable={opened.ownerId === meId}
        onClose={() => setOpenId('')} onDeleted={() => { setPages(current => current.filter(page => page.id !== opened.id)); setOpenId('') }} />}
    </div>}
  </Panel>
}

function EarlierPage({ page, timeZone, showOwner, deletable, onClose, onDeleted }: {
  page: CustomPage
  timeZone: string
  showOwner: boolean
  deletable: boolean
  onClose: () => void
  onDeleted: () => void
}) {
  const entries = useMemo(() => reportEntries(page.id), [page.id])
  const [deleting, setDeleting] = useState(false)
  return <>
    <CustomReportSheet title={page.title} subtitle={showOwner ? page.ownerName : undefined} columns={page.columns}
      showUpdated={page.displayFields?.includes('updatedAt') ?? false} timeZone={timeZone} store={entries} emptyNote="No entries yet"
      actions={<>
        {deletable && <Button size="sm" icon={<Trash2 />} onClick={() => setDeleting(true)}>Delete page</Button>}
        <Button size="sm" icon={<X />} onClick={onClose}>Close</Button>
      </>} />
    {deleting && <DeleteReportDialog title="Delete earlier page"
      description={`Delete “${page.title}” and all its columns and entries?`}
      onClose={() => setDeleting(false)}
      onDelete={async () => {
        await customReportsApi.deletePage(page.id)
        onDeleted()
      }} />}
  </>
}
