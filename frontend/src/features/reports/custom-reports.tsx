import { useEffect, useState } from 'react'
import { FileText, Plus } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { compareStaffOrder } from '@/shared/model/staff-order'
import { useStore } from '@/shared/state/crm-store'
import { EmptyState, Panel } from '@/shared/ui/display'
import { Button, Field, SearchInput, Select } from '@/shared/ui/primitives'
import { PageTitleDialog } from './custom-report-dialogs'
import { CustomReportSheet } from './custom-report-sheet'
import { customReportsApi, type CustomPage } from './custom-reports-api'

import '@/styles/job-requirement-form.css'
import '@/styles/todo-sheet.css'

function ReadError({ message, onRetry }: { message: string; onRetry: () => void }) {
  return <div role="alert" className="flex flex-wrap items-center gap-2 px-4 py-3 text-sm text-ink">
    <p>{message}</p><Button size="sm" onClick={onRetry}>Try again</Button>
  </div>
}

export default function CustomReports() {
  const store = useStore()
  const management = store.can('all_reports')
  const timeZone = store.agencyTimezone || 'Asia/Kolkata'
  const [pages, setPages] = useState<CustomPage[] | null>(null)
  const [owner, setOwner] = useState('')
  const [search, setSearch] = useState('')
  const [selectedId, setSelectedId] = useState('')
  const [creating, setCreating] = useState(false)
  const [revision, setRevision] = useState(0)
  const [error, setError] = useState('')
  const reload = () => setRevision(value => value + 1)

  useEffect(() => {
    const controller = new AbortController()
    setError('')
    customReportsApi.list(undefined, controller.signal).then(result => {
      if (!controller.signal.aborted) setPages(result)
    }).catch(failure => {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'Could not load report pages.')
    })
    return () => controller.abort()
  }, [revision])

  const owners = new Map<string, { id: string; name: string; role?: string }>(
    store.users.map(({ id, name, role }) => [id, { id, name, role }]),
  )
  for (const { ownerId, ownerName } of pages ?? []) {
    if (!owners.has(ownerId)) owners.set(ownerId, { id: ownerId, name: ownerName })
  }
  const ownerOptions = [...owners.values()].sort(compareStaffOrder)
  const searchKey = search.trim().toLocaleLowerCase()
  const visible = (pages ?? []).filter(page => (!management || !owner || page.ownerId === owner) && page.title.toLocaleLowerCase().includes(searchKey))
  const selected = visible.find(page => page.id === selectedId) ?? visible[0]
  const savePage = (saved: CustomPage) => {
    setPages(current => [saved, ...(current ?? []).filter(page => page.id !== saved.id)])
    setSelectedId(saved.id)
    reload()
  }

  return <div className="grid min-w-0 gap-4 xl:grid-cols-[minmax(14rem,18rem)_minmax(0,1fr)]">
    <Panel className="min-w-0 self-start">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-semibold text-ink">Report pages</h2>
        <Button size="sm" icon={<Plus />} onClick={() => setCreating(true)}>New page</Button>
      </div>
      <div className="grid gap-3">
        {management && <Field label="Owner">
          <Select value={owner} onChange={event => { setOwner(event.target.value); setSelectedId('') }}>
            <option value="">All owners</option>
            {ownerOptions.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          </Select>
        </Field>}
        <SearchInput placeholder="Search report pages" value={search} onChange={setSearch} />
      </div>
      {visible.length > 0 && <nav aria-label="Report pages" className="mt-4 max-h-[24rem] overflow-y-auto">
        <ul className="grid gap-1">
          {visible.map(page => <li key={page.id}>
            <button type="button" aria-current={page.id === selected?.id ? 'page' : undefined} onClick={() => setSelectedId(page.id)}
              className={cn('flex w-full items-start gap-2 rounded-control px-3 py-2 text-left hover:bg-field', page.id === selected?.id && 'bg-field')}>
              <FileText size={16} className="mt-0.5 shrink-0 text-ink-500" aria-hidden="true" />
              <span className="min-w-0 break-words text-sm font-medium text-ink">
                {page.title}
                {management && <span className="block text-xs font-normal text-ink-500">{page.ownerName}</span>}
              </span>
            </button>
          </li>)}
        </ul>
      </nav>}
    </Panel>
    {selected ? <CustomReportSheet key={selected.id} report={selected} timeZone={timeZone}
      editable={selected.editable && selected.ownerId === store.me.id} onPageSaved={savePage}
      onPageDeleted={id => {
        setPages(current => (current ?? []).filter(page => page.id !== id))
        setSelectedId('')
        reload()
      }} onEntrySaved={reload} />
      : <Panel flush className="self-start">
        {error ? <ReadError message={error} onRetry={reload} /> : pages === null
          ? <p role="status" className="p-4 text-sm text-ink-500">Loading report pages…</p>
          : <EmptyState title={searchKey || owner ? 'No pages match your filters' : 'No report pages yet'} />}
      </Panel>}
    {creating && <PageTitleDialog onClose={() => setCreating(false)} onSaved={saved => {
      setOwner('')
      setSearch('')
      savePage(saved)
    }} />}
  </div>
}
