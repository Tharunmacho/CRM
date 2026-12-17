import { compareTaskOwnerOrder } from '@/shared/model/staff-order'
import { normalizeSearch } from '@/features/candidates/data-bank-search'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useSearchParams } from 'react-router-dom'
import { FileSpreadsheet, ListChecks, Loader2, RefreshCw, TriangleAlert, Users } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { Button, SearchInput, Select } from '@/shared/ui/primitives'
import { EmptyState, PageHeader } from '@/shared/ui/display'
import { ReassignAgencyDialog } from '@/features/staff/reassign-candidates-dialog'
import { ReminderBanner } from '@/features/daily-report/reminder-banner'
import { StageModal } from '@/features/workflow/components/stage-modal'
import { applicationFormHref } from '@/features/application-form/form-model'
import { saveApplicationForm } from '@/features/application-form/form-api'
import {
  exportLabel, isClosed, listTitle, parseView, recruiterWork, taskRows, viewEmptyTitle, viewSummary, viewTabs, type TaskRow, type DailyView, type DailyWorkResponse,
} from '@/features/daily-work/daily-work-model'
import { downloadDailyWork } from '@/features/daily-work/daily-work-export'
import { canDeleteNote, deleteFailure, withoutNotes } from '@/features/daily-work/note-delete-model'
import { agencyDay } from '@/shared/lib/task-time'
import { useCurrentProcessCount, useDailyWork, useFollowUp } from '@/features/daily-work/use-daily-work'
import { NotesCell, TaskTable } from './task-table'
import { ViewTabs, viewTabId } from './view-tabs'
import { WorkBoard } from './daily-staff-board'
import '@/styles/daily-work.css'
import '@/styles/daily-work-board.css'
import '@/styles/tasks-table.css'

/**
 * Every recruiter's candidates on one page: the ones they hold (to call, and moving through the stages) and what happened to each
 * today: called, stage moved, remark written. The cards show, per recruiter, how many candidates they hold and how many of them
 * were called, moved or remarked today; a card filters the list. A recruiter sees only their own.
 */
export function DailyWork({ onOpenAll }: { onOpenAll: () => void }) {
  const store = useStore()
  const [params, setParams] = useSearchParams()
  const navigate = useNavigate()
  const supervisor = store.can('all_reports')
  const staffFilter = supervisor ? params.get('staff') || 'all' : undefined
  // The view (?view=): Current process (the default), Declined, Rejected, Travelled or All. One request per view; a view already read is shown at once.
  const view = parseView(params.get('view'))
  const [query, setQuery] = useState('')
  const [q, setSearch] = useState('')
  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(normalizeSearch(query)), 250)
    return () => window.clearTimeout(timer)
  }, [query])
  const daily = useDailyWork({ staff: staffFilter, view, q })
  const follow = useFollowUp({ staff: staffFilter, q })
  const capped = Boolean(daily.data?.truncated || follow.data?.truncated)
  const currentCount = useCurrentProcessCount({ staff: staffFilter, q })
  // The cards and the strip always cover everyone's CURRENT process, whichever recruiter or view the list below is on.
  const separateCount = !!q || (supervisor && staffFilter !== 'all')
  const allCurrentCount = useCurrentProcessCount({ staff: supervisor ? 'all' : undefined, enabled: separateCount })
  const boardCounts = (separateCount ? allCurrentCount : currentCount).data?.byOwner
  const filtered = supervisor && staffFilter !== 'all'
  const separateFollow = filtered || !!q
  const separateBoard = separateFollow || view !== 'current'
  const everyoneDaily = useDailyWork({ staff: filtered ? 'all' : staffFilter, enabled: separateBoard })
  const everyoneFollow = useFollowUp({ staff: 'all', enabled: separateFollow })
  // While the next view loads, the rows on screen stay (dimmed); the pair remembers which view they belong to.
  const kept = useRef<{ view: DailyView; data: DailyWorkResponse } | null>(null)
  if (daily.data) kept.current = { view, data: daily.data }
  const shown = daily.data ? { view, data: daily.data } : kept.current
  const needsFollow = view === 'current' || view === 'all'
  const waiting = (!daily.data && daily.loading) || (needsFollow && follow.loading)
  const keptBoard = useRef<DailyWorkResponse | null>(null)
  const boardNow = separateBoard ? everyoneDaily.data : daily.data
  if (boardNow) keptBoard.current = boardNow
  const currentSeen = useRef<{ staff?: string; q: string; count: number } | null>(null)
  const [idleOnly, setIdleOnly] = useState(false)
  const [reassignAgency, setReassignAgency] = useState(false)
  const [openApp, setOpenApp] = useState<{ id: string; stage?: number } | null>(null)
  const zone = store.agencyTimezone || 'Asia/Kolkata'
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  // A deleted note leaves the screen at once (its id waits here until the server answers and the list is read again); a refusal brings it back.
  const [hiddenNotes, setHiddenNotes] = useState<ReadonlySet<string>>(() => new Set())
  const [noteError, setNoteError] = useState('')
  const hide = <T extends { notes?: { id: string }[]; todayNotes?: { id: string }[] }>(items: T[]): T[] => (hiddenNotes.size ? items.map((item) => withoutNotes(item, hiddenNotes)) : items)

  const setStaff = (value: string) => setParams((previous) => {
    const next = new URLSearchParams(previous)
    if (value && value !== 'all') next.set('staff', value); else next.delete('staff')
    return next
  })
  const setView = (value: DailyView) => setParams((previous) => {
    const next = new URLSearchParams(previous)
    if (value !== 'current') next.set('view', value); else next.delete('view')
    return next
  })
  const refreshAll = async () => { await Promise.all([daily.refresh(), follow.refresh(), currentCount.refresh(), ...(separateCount ? [allCurrentCount.refresh()] : []), ...(separateBoard ? [everyoneDaily.refresh()] : []), ...(separateFollow ? [everyoneFollow.refresh()] : [])]) }

  const today = shown?.data.agencyDate ?? ''
  // Follow-up placements are part of the current process (Current process and All); the closed views list only what ended.
  const withFollowUp = shown?.view === 'current' || shown?.view === 'all'
  const rows = useMemo(() => taskRows(hide(shown?.data.items ?? []), withFollowUp ? hide(follow.data?.items ?? []) : [], today, zone), [shown?.data, withFollowUp, follow.data, today, zone, hiddenNotes]) // eslint-disable-line react-hooks/exhaustive-deps
  const boardDaily = keptBoard.current
  const boardFollow = separateFollow ? everyoneFollow.data : follow.data
  const everyoneRows = useMemo(() => taskRows(hide(boardDaily?.items ?? []), hide(boardFollow?.items ?? []), today, zone), [boardDaily, boardFollow, today, zone, hiddenNotes]) // eslint-disable-line react-hooks/exhaustive-deps
  const work = useMemo(() => {
    const work = recruiterWork(everyoneRows)
    if (!boardCounts) return work
    for (const [id, assigned] of Object.entries(boardCounts)) {
      const person = work.get(id)
      if (person) work.set(id, { ...person, assigned, untouched: Math.max(0, assigned - (person.assigned - person.untouched)) })
      else work.set(id, { assigned, untouched: assigned, called: 0, calledAll: 0, moved: 0, movedAll: 0, remarks: 0 })
    }
    for (const id of work.keys()) if (!(id in boardCounts)) work.delete(id)
    return work
  }, [everyoneRows, boardCounts])

  const forgetNote = (id: string) => setHiddenNotes((previous) => { const next = new Set(previous); next.delete(id); return next })
  const deleteNote = (id: string) => {
    setNoteError('')
    setHiddenNotes((previous) => new Set(previous).add(id))
    void (async () => {
      try { await store.deleteRemark(id) }
      catch (failure) { forgetNote(id); setNoteError(deleteFailure(failure)); return }
      await refreshAll().catch(() => undefined)
      forgetNote(id)
    })()
  }

  // The same list the screen shows, as an Excel file: everyone or the chosen recruiter for a supervisor, the recruiter's own list otherwise.
  const exportList = async (person: string) => {
    if (exporting) return
    setExporting(true); setExportError('')
    try { await downloadDailyWork(supervisor ? staffFilter : store.me.id, agencyDay(new Date(), zone), person, view, q) }
    catch (failure) { setExportError(failure instanceof Error ? failure.message : 'The Excel file could not be created. Please try again.') }
    finally { setExporting(false) }
  }

  if (!shown && daily.loading) return <div className="tk dw"><PageHeader title="Tasks" />
    <section className="dw-panel dw-state" aria-busy="true"><p role="status">Loading your candidates…</p></section></div>
  if (!shown && daily.error) return <div className="tk dw"><PageHeader title="Tasks" />
    <section className="dw-panel dw-state"><TriangleAlert size={22} aria-hidden="true" />
      <p role="alert" className="dw-state-title">{daily.error}</p><p>We could not load the list. Check your connection and try again.</p>
      <Button variant="primary" onClick={() => void refreshAll()}>Try again</Button></section></div>
  if (!shown) return null

  const data = shown.data
  const mine = !supervisor
  const roster = (boardDaily?.staff ?? data.staff ?? []).map((s) => ({ userId: s.userId, name: s.name, active: s.active }))
  // A recruiter's own card: the same figures, for themselves only.
  if (!supervisor && !roster.some((r) => r.userId === store.me.id)) roster.push({ userId: store.me.id, name: store.me.name, active: true })
  for (const s of boardFollow?.staff ?? []) if (!roster.some((r) => r.userId === s.userId)) roster.push({ userId: s.userId, name: s.name, active: s.active })
  const person = supervisor && staffFilter && staffFilter !== 'all' ? roster.find((s) => s.userId === staffFilter)?.name ?? store.user(staffFilter)?.name ?? 'Recruiter' : ''
  const title = mine ? 'My candidates' : listTitle(person)

  const summary = waiting ? 'Loading…' : viewSummary(shown.view, rows.length, supervisor && !person ? data.staffCount : undefined)
  if (daily.data && follow.data && withFollowUp) currentSeen.current = { staff: staffFilter, q, count: rows.filter((row) => !isClosed(row)).length }
  const seen = currentSeen.current
  const currentTotal = currentCount.data?.total ?? (!capped && seen && seen.staff === staffFilter && seen.q === q ? seen.count : undefined)
  const tabs = viewTabs({ ...data.viewCounts, current: undefined }, currentTotal)
  const error = daily.error || (needsFollow ? follow.error : '')
  const failed = (!daily.data && !!daily.error) || (needsFollow && !follow.data && !!follow.error)
  const noteRow = openApp && rows.find(row => row.applicationId === openApp.id)
  const canWorkRow = (row: TaskRow) => (!!row.taskId || (isClosed(row) && !!row.applicationId)) && (store.can('work_any_candidate') || row.ownerId === store.me.id)
  const addNote = async (row: TaskRow, text: string) => {
    if (row.taskId) await store.addRemark(row.taskId, text, 'note')
    else if (isClosed(row) && row.applicationId) await store.addEndedRemark(row.applicationId, text, 'note')
    else throw new Error('This task is no longer available.')
    await refreshAll()
  }
  const open = (row: { applicationId: string | null; candidateId: string; stage: number | null }) =>
    row.applicationId ? setOpenApp({ id: row.applicationId, stage: row.stage ?? undefined }) : navigate(applicationFormHref(row.candidateId))

  return (
    <div className="tk dw dwb">
      <ReminderBanner />
      <PageHeader title="Tasks"
        actions={<>
          {store.can('reassign') && <Button onClick={() => setReassignAgency(true)}>Reassign by agency</Button>}
          <Button onClick={onOpenAll}><ListChecks size={15} aria-hidden="true" />All 48-hour tasks</Button>
          <Button onClick={() => void refreshAll()}><RefreshCw size={15} aria-hidden="true" />Refresh</Button>
          <Button onClick={() => void exportList(mine ? store.me.name : person)} disabled={exporting} aria-busy={exporting}>
            {exporting ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <FileSpreadsheet size={15} aria-hidden="true" />}{exporting ? 'Preparing…' : exportLabel(view)}
          </Button>
        </>} />

      <div className="dw-alerts">
        {(data.truncated || follow.data?.truncated) && <p className="is-warn" role="status"><TriangleAlert size={16} aria-hidden="true" />
          Not every candidate is listed. {supervisor ? 'Pick a recruiter to see all of theirs.' : ''}</p>}
        {exportError && <p className="is-warn" role="alert"><TriangleAlert size={16} aria-hidden="true" />{exportError}</p>}
        {noteError && <p className="is-warn" role="alert"><TriangleAlert size={16} aria-hidden="true" />{noteError}</p>}
        {daily.error && !failed && <p className="is-warn" role="status"><TriangleAlert size={16} aria-hidden="true" />The list could not refresh just now ({daily.error}). Showing the last version.</p>}
      </div>

      {supervisor
        ? <WorkBoard people={roster} work={work} selected={staffFilter ?? 'all'} onSelect={setStaff} idleOnly={idleOnly} onClearIdle={() => setIdleOnly(false)} />
        : <WorkBoard solo people={roster.filter((r) => r.userId === store.me.id)} work={work} selected={store.me.id} onSelect={() => undefined} idleOnly={false} onClearIdle={() => undefined} />}

      <section className="dw-panel" aria-label="Candidates">
        <div className="dw-panel-head">
          <div><h2>{supervisor && <Users size={16} aria-hidden="true" />} {title}</h2>
            <p className="dw-summary" aria-live="polite">{summary}</p></div>
          <SearchInput value={query} onChange={setQuery} placeholder="Search candidates (separate terms with commas)" />
          {supervisor && <Select value={staffFilter ?? 'all'} onChange={(e) => setStaff(e.target.value)} className="tk-select" aria-label="Filter by recruiter">
            <option value="all">All recruiters</option>
            {[...roster].sort(compareTaskOwnerOrder).map((s) => <option key={s.userId} value={s.userId}>{s.name}{!s.active ? ' (inactive)' : ''}</option>)}
          </Select>}
        </div>

        <ViewTabs tabs={tabs} active={view} onChange={setView} />

        {failed ? (
          <div className="dw-state" role="group" aria-label="The list could not be loaded"><TriangleAlert size={22} aria-hidden="true" />
            <p role="alert" className="dw-state-title">{error}</p>
            <Button variant="primary" onClick={() => void refreshAll()}>Try again</Button></div>
        ) : rows.length === 0 && !waiting ? (
          <EmptyState title={q ? 'No matching candidates' : view !== 'current' ? viewEmptyTitle(view) : mine ? 'No candidates assigned' : person ? `${person} has no candidates` : 'No candidates assigned'}
            description={q ? 'Try another search or change the filters.' : view !== 'current' ? (person ? 'Pick another recruiter, or show everyone.' : 'They appear here as soon as a placement ends this way.')
              : mine ? 'Candidates assigned to you appear here.' : person ? 'Pick another recruiter, or show everyone.' : 'Candidates appear here once they are assigned to a recruiter.'}
            action={person ? <Button onClick={() => setStaff('all')}>Show all recruiters</Button> : undefined} />
        ) : (
          <TaskTable rows={rows} zone={zone} labelledBy={viewTabId(view)} busy={waiting} supervisor={supervisor} staffName={(id) => store.user(id)?.name}
            canWork={canWorkRow}
            onOpen={open} onViewStage={open} onProfile={(row) => navigate(`/candidates/${row.candidateId}`)}
            onSaveDoc={async (row, iso) => { if (!row.applicationId) return; await saveApplicationForm(row.candidateId, { applicationId: row.applicationId }, { application: { commencementDate: iso } }); await refreshAll() }}
            onRemark={async (row, text) => { if (row.taskId) await store.addRemark(row.taskId, text); else if (isClosed(row) && row.applicationId) await store.addEndedRemark(row.applicationId, text); else return; await refreshAll() }}
            onClearRemark={async (row) => { if (row.taskId) await store.clearRemark(row.taskId); else if (isClosed(row) && row.applicationId) await store.clearEndedRemark(row.applicationId); else return; await refreshAll() }}
            onAddNote={addNote} authorName={store.me?.name}
            canDeleteNote={(row, note) => canDeleteNote(note, row, store.me)} onDeleteNote={(_row, note) => deleteNote(note.id)} />
        )}
      </section>
      {reassignAgency && <ReassignAgencyDialog onClose={() => setReassignAgency(false)} onSaved={() => void refreshAll().catch(() => undefined)} />}
      <StageModal applicationId={openApp?.id ?? null} open={!!openApp} focusStage={openApp?.stage} dailyNotes={noteRow && (
        <NotesCell key={noteRow.applicationId} row={noteRow} zone={zone} canAdd={canWorkRow(noteRow)}
          authorName={store.me?.name} onAdd={addNote} />
      )} onStageRecorded={() => void refreshAll().catch(() => undefined)} onClose={() => { setOpenApp(null); void refreshAll() }} />
    </div>
  )
}
