import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Navigate, useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { cn } from '@/shared/lib/cn'
import { ChevronsDownUp, ChevronsUpDown, Download, ListOrdered, RefreshCw, Search, UserCog, UserMinus, UserPlus } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { liveInterval } from '@/shared/state/live'
import { withoutDeleted } from '@/shared/state/candidate-removal'
import { api, ApiError, fileHref } from '@/shared/api/client'
import type { Candidate } from '@/shared/model/types'
import { EmptyState, PageHeader, Panel } from '@/shared/ui/display'
import { LeadsSkeleton } from '@/features/leads/components/leads-skeleton'
import { Button, Select } from '@/shared/ui/primitives'
import { useSkillFacets } from '@/features/candidates/use-skill-facets'
import { ReassignCandidatesDialog } from '@/features/staff/reassign-candidates-dialog'
import { UnassignCandidatesDialog } from '@/features/staff/unassign-candidates-dialog'
import { bankColumnChoices, bankContext, candidateSearchMarker, dataBankColumns, formOrderId } from '@/features/candidates/components/data-bank-columns'
import { applicationFormHref } from '@/features/application-form/form-model'
import { DataBankExpanded } from '@/features/candidates/components/data-bank-expanded'
import { JobTitleSummaryDrawer } from '@/features/candidates/components/job-title-summary-drawer'
import { summaryQuery, type SummaryRow } from '@/features/candidates/job-title-summary'
import { BANK_GROUPS, type BankCandidate } from '@/features/candidates/data-bank-fields'
import { inDataBank } from '@/features/candidates/data-bank-assignment'
import { useFormOptions } from '@/features/form-options/use-form-options'
import { DataBankFilters } from '@/features/candidates/components/data-bank-filters'
import { DataBankStats } from '@/features/candidates/components/data-bank-stats'
import { poolAfterCardPress, statCards } from '@/features/candidates/data-bank-stats'
import { CandidateEditDialog } from '@/features/candidates/components/candidate-edit-dialog'
import { DbTable, leadingWidth, useElementWidth } from '@/features/candidates/components/db-table'
import { fitColumns } from '@/features/candidates/components/column-fit'
import { ColumnMenu, useColumnChoices } from '@/features/candidates/components/column-menu'
import { Pager } from '@/features/candidates/components/db-parts'
import { normalizeSearch, searchTerms } from '@/features/candidates/data-bank-search'
import { ALL_CANDIDATES_LABEL, MY_NEW_LABEL, SHOW_ALL_LABEL, countLine, myNewEmptyCopy, startsOnMyNew } from '@/features/candidates/data-bank-scope'
import {
  activeFilterCount, assignWaitingLabel, assignWaitingMessage, canAssignWaiting, canUnassignCandidate, emptyPoolCopy, poolCountsPath, poolFromLink, travelLinkTarget,
  type AssignWaitingResult, type DataBankPool, type PoolCounts,
} from '@/features/candidates/data-bank-pools'
import '@/styles/data-bank-v2.css'
import '@/styles/data-bank-top.css'
import '@/styles/candidate-tables.css'
import { isAdminLevel } from '@/shared/model/role-labels'

const SORT_OPTIONS: [string, string][] = [
  ['new_first:desc', 'New candidates first'],
  ['assigned:desc', 'Recently assigned first'],
  ['added:desc', 'Newest first'], ['added:asc', 'Oldest first'], ['name:asc', 'Name A–Z'], ['name:desc', 'Name Z–A'],
  ['phone:asc', 'Phone number'], ['job_title:asc', 'Job title A–Z'], ['experience:desc', 'Most experience'], ['experience:asc', 'Least experience'],
  ['passport:desc', 'Passport saved first'], ['source:asc', 'Source'], ['owner:asc', 'Recruiter'], ['order:asc', 'Last job A–Z'],
  ['last_client:asc', 'Last client A–Z'],
  ['country:asc', 'Preferred country'], ['service:asc', 'Service charges'], ['interest:asc', 'Interest level'],
  ['stage:desc', 'Last stage: highest first'], ['stage:asc', 'Last stage: lowest first'], ['status:asc', 'Status'],
]

/** Short, so results follow the typing. Only typing (search text, column filters) waits; page, sort, pool and the first load go at once. */
const SEARCH_DELAY_MS = 180
/** A candidate or staff change is fetched once, this long after the last event of a burst. */
const LIVE_RELOAD_DEBOUNCE_MS = 500
/** Poll while the live stream is down (while it is up the safety net is slower, see live.ts). */
const LIVE_RELOAD_POLL_MS = 30_000

/**
 * The Data Bank: every candidate with no job in progress and no flight (never mapped, or unmapped, declined, rejected or moved off
 * their last job). Mapping a candidate to a job takes them out; ending that job puts them back. Travelled candidates have their own
 * page, so an old link with `?travelled=yes` goes there (any other travel value is dropped from the link).
 */
export default function DataBankRoute() {
  const location = useLocation()
  const target = travelLinkTarget(location.search)
  return target ? <Navigate to={target} replace /> : <DataBankPage />
}

function DataBankPage() {
  const store = useStore()
  const navigate = useNavigate()
  const [searchParams, setSearchParams] = useSearchParams()
  // Every staff user sees every candidate (PRD), so the staff filter is open to all roles.
  const staffFilter = searchParams.get('staff') || ''
  const changeStaff = (staff: string) => setSearchParams(previous => {
    const next = new URLSearchParams(previous)
    if (staff) next.set('staff', staff)
    else next.delete('staff')
    return next
  })
  const [query, setQuery] = useState('')
  const [pool, setPool] = useState<DataBankPool>(() => poolFromLink(searchParams.get('pool')))
  const [selected, setSelected] = useState<string[]>([])
  const [reassigning, setReassigning] = useState<string[] | null>(null)
  const [unassigning, setUnassigning] = useState<string[] | null>(null)
  const [skills, setSkills] = useState<string[]>([])
  const [skillMode, setSkillMode] = useState<'all' | 'any'>('all')
  const [skillStatus, setSkillStatus] = useState('all')
  const [page, setPage] = useState(0)
  // Staff open on their own new candidates (newest assignment first); one click shows the whole Data Bank. A link that names a
  // recruiter or a pool (the dashboard, the staff screen) is a deliberate request for that list, so it opens as before.
  const [mineNew, setMineNew] = useState(() => startsOnMyNew(store.me.role, searchParams.get('staff'), searchParams.get('pool')))
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' }>(() => (mineNew ? { key: 'assigned', dir: 'desc' } : { key: 'new_first', dir: 'desc' }))
  const [columnFilters, setColumnFilters] = useState<Record<string, string>>({})
  const [moreOpen, setMoreOpen] = useState(false)
  const [summaryOpen, setSummaryOpen] = useState(false)
  const [pageSize, setPageSize] = useState(20)
  const [boxRef, boxWidth] = useElementWidth<HTMLDivElement>()
  const [savedColumnChoices, setColumnChoices] = useColumnChoices('data-bank')
  const columnChoices = useMemo(() => bankColumnChoices(savedColumnChoices), [savedColumnChoices])
  const [expanded, setExpanded] = useState<string[]>([])
  const { options: formOptions } = useFormOptions()
  const [editing, setEditing] = useState<Candidate | null>(null)
  // `size` is the page size the snapshot was read with, so S.No stays right while a new page size loads.
  const [snapshot, setSnapshot] = useState<{ items: BankCandidate[]; total: number; page: number; size: number; scope: string } | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [exporting, setExporting] = useState(false)
  const [poolCounts, setPoolCounts] = useState<{ scope: string; counts: PoolCounts } | null>(null)
  const [assigningWaiting, setAssigningWaiting] = useState(false)
  const [mutationError, setMutationError] = useState('')
  const [refreshToken, setRefreshToken] = useState(0)
  // One counter every read of this page follows (list, pool counts, skill facets): bumping it refetches the three in parallel.
  // `silent` reloads (live events, the safety poll) keep the table as it is instead of dimming it and disabling the buttons.
  const [reload, setReload] = useState({ n: 0, silent: false })
  const reloadPage = useCallback((silent = false) => setReload(current => ({ n: current.n + 1, silent })), [])
  useEffect(() => liveInterval(() => reloadPage(true), LIVE_RELOAD_POLL_MS, ['candidates', 'users'], { debounceMs: LIVE_RELOAD_DEBOUNCE_MS, safetyMs: LIVE_RELOAD_POLL_MS }), [reloadPage])
  const refreshRef = useRef({ ensureFresh: store.ensureFresh, refresh: store.refresh })
  refreshRef.current = { ensureFresh: store.ensureFresh, refresh: store.refresh }
  const staffScopeKey = `${store.me.id}:${staffFilter}:${refreshToken}`
  const [directoryRead, setDirectoryRead] = useState<{ key: string; error: string } | null>(null)
  useEffect(() => {
    let active = true
    const request = refreshToken ? refreshRef.current.refresh({ keepCurrent: true }) : refreshRef.current.ensureFresh()
    void request
      .then(() => { if (active) setDirectoryRead({ key: staffScopeKey, error: '' }) })
      .catch(error => { if (active) setDirectoryRead({ key: staffScopeKey, error: error instanceof Error ? error.message : 'We could not load who looks after each candidate.' }) })
    return () => { active = false }
  }, [staffScopeKey])
  const directoryReady = directoryRead?.key === staffScopeKey && !directoryRead.error
  // The list, the pool counts and the skill facets are the server's answers and do not wait for this: it only fills the
  // recruiter names, which show a placeholder meanwhile.
  const directoryError = directoryRead?.key === staffScopeKey ? directoryRead.error : ''
  // Only for the counts' fallback (the server's counts are unavailable): the loaded candidates the Data Bank holds, like the server's rule.
  const bankCandidates = useMemo(
    () => store.candidates.filter(candidate => (!staffFilter || candidate.ownerId === staffFilter) && inDataBank(store.applicationsFor(candidate.id))),
    [store.candidates, store.applicationsFor, staffFilter],
  )
  const showMyNew = () => { setMineNew(true); setPool('all'); changeStaff(''); setSort({ key: 'assigned', dir: 'desc' }) }
  const showAll = () => { setMineNew(false); setSort(current => (current.key === 'assigned' ? { key: 'new_first', dir: 'desc' } : current)) }
  // Any choice that names another list (a pool card, a recruiter) leaves "my new candidates" instead of silently emptying it.
  useEffect(() => { if (mineNew && (staffFilter || pool !== 'all')) showAll() }, [staffFilter, pool])  // eslint-disable-line react-hooks/exhaustive-deps
  // `bank=true`: the server's Data Bank rule (no job in progress, no flight) for the list, its skill facets and its Excel file.
  const facetParams = new URLSearchParams({ bank: 'true', pool, ...(mineNew ? { staff: store.me.id } : staffFilter ? { staff: staffFilter } : {}) }).toString()
  const coverage = useSkillFacets(facetParams, `${refreshToken}:${reload.n}`)
  const filterCount = activeFilterCount(columnFilters, staffFilter, skills, skillStatus)
  const hasFilters = filterCount > 0 || Boolean(query.trim()) || pool !== 'all'
  const setColumnFilter = (key: string, value: string) => setColumnFilters(previous => ({ ...previous, [key]: value }))
  const resetFilters = () => { setQuery(''); setPool('all'); setSkills([]); setSkillStatus('all'); setSkillMode('all'); setColumnFilters({}); changeStaff('') }

  const searched = normalizeSearch(query)
  const mark = useMemo(() => candidateSearchMarker(searchTerms(searched)), [searched])
  const params = new URLSearchParams({ bank: 'true', q: searched, pool, skill_mode: skillMode, missing_skills: String(skillStatus === 'missing'), column_filters: JSON.stringify(columnFilters), sort: sort.key, direction: sort.dir })
  if (mineNew) params.set('mine_new', 'true')
  else if (staffFilter) params.set('staff', staffFilter)
  skills.forEach(skill => params.append('skills', skill))
  const filterQuery = params.toString()
  // The total opens the entire current selection. A title narrows it to that row.
  const pickJobTitle = (row: SummaryRow) => {
    if (row.kind !== 'total') setColumnFilters(previous => ({ ...previous, job_title: row.filter }))
    setSummaryOpen(false)
  }
  // Keep showing the previous page while a new search loads, so the list never blinks empty and the filters keep their place.
  const result = snapshot
  const stale = !!snapshot && snapshot.scope !== filterQuery
  useEffect(() => { setPage(0); setSelected([]); setReassigning(null); setUnassigning(null) }, [filterQuery, pageSize])
  // Typing waits a moment so results follow it; everything else (first load, page, sort, pool, page size, live reloads) goes at once.
  const searchSignature = `${searched}\u0000${JSON.stringify(columnFilters)}`
  const loadMeta = useRef({ key: `${filterQuery}|${pageSize}`, search: searchSignature, typing: false, reloadN: 0, refreshToken })
  useEffect(() => {
    const meta = loadMeta.current
    const key = `${filterQuery}|${pageSize}`
    if (meta.search !== searchSignature) { meta.search = searchSignature; meta.typing = true }
    const filtersChanged = meta.key !== key
    meta.key = key
    // Only a bare live/poll reload is quiet; a search, a page, the Refresh button or a dialog save shows its progress.
    const background = reload.silent && meta.reloadN !== reload.n && meta.refreshToken === refreshToken && !filtersChanged && !meta.typing
    meta.reloadN = reload.n
    meta.refreshToken = refreshToken
    // A new search starts on page 0 (the effect above moves there, which loads once); do not fetch a page that is about to be left.
    if (filtersChanged && page !== 0) return
    const controller = new AbortController()
    const quiet = background
    if (!quiet) { setLoading(true); setLoadError('') }
    const load = () => {
      meta.typing = false
      api.get<{ items: BankCandidate[]; total: number; page: number }>(`/candidates?${filterQuery}&page=${page}&page_size=${pageSize}`, { signal: controller.signal })
        .then(data => { if (!controller.signal.aborted) setSnapshot({ ...data, size: pageSize, scope: filterQuery }) })
        .catch(error => {
          if (controller.signal.aborted) return
          // An open browser can receive the new screen before its API is updated.
          // Use an available server sort and keep the displayed selection honest.
          if (sort.key === 'new_first' && error instanceof ApiError && error.status === 422 && error.message === 'We cannot sort by this column.') {
            setSort({ key: 'added', dir: 'desc' })
            return
          }
          // A background reload that fails keeps the page that is on screen; the next event or poll tries again.
          if (quiet) return
          setLoadError(error instanceof Error ? error.message : 'We could not search. Please try again.')
        })
        .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    }
    const timer = meta.typing ? window.setTimeout(load, SEARCH_DELAY_MS) : undefined
    if (timer === undefined) load()
    return () => { if (timer !== undefined) window.clearTimeout(timer); controller.abort() }
  }, [filterQuery, searchSignature, page, pageSize, reload, refreshToken, store.me.id])
  const rows = withoutDeleted(result?.items ?? [])
  // Handlers and columns keep their identity between renders (a selection tick, a popover, a typed letter), so the memoised
  // table rows are not rebuilt; they change only with the workspace, the form options or the recruiter directory.
  const openCandidate = useCallback((candidate: Candidate) => navigate(applicationFormHref(candidate.id, formOrderId(store, candidate.id))), [navigate, store])
  const reassignOne = useCallback((candidate: Candidate) => { setMutationError(''); setReassigning([candidate.id]) }, [])
  const directoryPending = !directoryReady && !directoryError
  const allColumns = useMemo(
    () => dataBankColumns({ store, onOpen: openCandidate, onReassign: reassignOne, onEdit: setEditing, options: formOptions, directoryPending, mark }),
    [store, openCandidate, reassignOne, formOptions, directoryPending, mark],
  )
  const fieldContext = useMemo(() => bankContext(store, formOptions), [store, formOptions])
  const toggleExpand = useCallback((id: string) => setExpanded(current => (current.includes(id) ? current.filter(value => value !== id) : [...current, id])), [])
  const selectable = store.can('reassign')
  // The arrow, the checkbox and S.No take their room first; the columns share what is left.
  const reserved = leadingWidth({ serial: true, selectable, expandable: true })
  const fit = useMemo(() => fitColumns(allColumns, boxWidth, { ...columnChoices, source: true }, reserved), [allColumns, boxWidth, columnChoices, reserved])
  const columns = useMemo(() => allColumns.filter((column) => fit.keys.includes(column.key)), [allColumns, fit])
  const countsScope = `${staffFilter}:${refreshToken}`
  useEffect(() => {
    const controller = new AbortController()
    // Best effort: the pools fall back to the loaded directory when the counts are unavailable.
    api.get<PoolCounts>(poolCountsPath(staffFilter || undefined), { signal: controller.signal })
      .then(counts => { if (!controller.signal.aborted) setPoolCounts({ scope: countsScope, counts }) })
      .catch(() => { if (!controller.signal.aborted) setPoolCounts(null) })
    return () => controller.abort()
  }, [countsScope, reload.n])
  const counts = poolCounts?.scope === countsScope ? poolCounts.counts : null
  const assignWaiting = async () => {
    if (assigningWaiting) return
    setAssigningWaiting(true); setMutationError('')
    try {
      const outcome = await api.post<AssignWaitingResult>('/candidates/assign-waiting')
      const message = assignWaitingMessage(outcome)
      store.notify(message.text, message.tone)
      setSelected([])
      try { await store.refresh({ keepCurrent: true }) } catch { store.notify('Candidates were assigned. Refresh the list to see the changes.', 'warn') }
      setRefreshToken(value => value + 1)
    } catch (error) { setMutationError(error instanceof Error ? error.message : 'We could not assign the waiting candidates. Please try again.') } finally { setAssigningWaiting(false) }
  }
  // The ticked candidates who have a recruiter now: the ones the admin can take back.
  const selectedOwned = rows.filter(row => selected.includes(row.id) && canUnassignCandidate(store.me.role, row.ownerId)).map(row => row.id)
  const exportExcel = async () => {
    setExporting(true); setMutationError('')
    try {
      const response = await fetch(fileHref(`/api/candidates/export?${filterQuery}`), { credentials: 'include' })
      if (!response.ok) throw new Error('We could not make the Excel file. Please try again.')
      const url = URL.createObjectURL(await response.blob())
      const link = document.createElement('a'); link.href = url; link.download = 'candidate-data-bank.xlsx'
      document.body.appendChild(link); link.click(); link.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (error) { setMutationError(error instanceof Error ? error.message : 'We could not make the Excel file. Please try again.') } finally { setExporting(false) }
  }

  // A hidden selection must not be reassigned after changing the talent pool.
  useEffect(() => { setSelected([]) }, [query, pool, skills, skillMode, skillStatus, page, pageSize])

  // Always a table. It fits the box (the least wanted columns hide first, every field stays in the expanded row); when even the
  // required columns do not fit (a phone, a narrow window) it keeps their least widths and scrolls sideways instead.
  const allOpen = rows.length > 0 && rows.every(row => expanded.includes(row.id))
  const cards = statCards({ all: counts?.all ?? bankCandidates.length, unassigned: counts?.unassigned ?? bankCandidates.filter((candidate) => !candidate.ownerId).length }, pool, store.me.role)
  const onFile = counts?.all ?? bankCandidates.length
  const total = result?.total ?? 0
  const loaded = result
  const failure = loadError
  const searching = loading
  const narrowed = filterCount > 0 || Boolean(query.trim())
  const busy = loading || stale
  const emptyState = searching && !loaded ? (
    <LeadsSkeleton rows={8} columns={7} label="Loading candidates…" />
  ) : failure && !loaded ? (
    <EmptyState title="We could not load the candidates" description={failure} action={<Button variant="primary" onClick={() => setRefreshToken(value => value + 1)}>Try again</Button>} />
  ) : mineNew && !narrowed ? (
    <EmptyState title={myNewEmptyCopy().title} description={myNewEmptyCopy().description} action={<Button variant="primary" onClick={showAll}>{SHOW_ALL_LABEL}</Button>} />
  ) : (
    <EmptyState
      title={searching ? 'Searching candidates…' : narrowed ? 'No matching candidates' : emptyPoolCopy(pool)?.title ?? 'No candidates yet'}
      description={
        narrowed ? 'Try another search or filter, or clear the filters to see everyone.'
          : emptyPoolCopy(pool)?.description ?? 'Add a candidate, or connect an email account so resumes come in on their own.'
      }
      action={narrowed ? <Button onClick={resetFilters}>Clear filters</Button> : <Button variant="primary" onClick={() => navigate('/add-candidate')}>Add candidate</Button>}
    />
  )

  return (
    <div className="db">
      <PageHeader
        title="Data Bank"
        actions={
          <>
            {canAssignWaiting(counts, store.can('reassign')) && (
              <Button variant="secondary" disabled={loading || !!loadError || assigningWaiting} icon={<UserCog className="h-4 w-4" />} onClick={() => void assignWaiting()}>
                {assignWaitingLabel(counts?.unassigned ?? 0, assigningWaiting)}
              </Button>
            )}
            {store.can('reassign') && selected.length > 0 && (
              <Button variant="secondary" disabled={loading || !!loadError} icon={<UserCog className="h-4 w-4" />} onClick={() => { setMutationError(''); setReassigning(selected.filter(id => rows.some(row => row.id === id))) }}>
                Reassign {selected.length}
              </Button>
            )}
            {isAdminLevel(store.me.role) && selectedOwned.length > 0 && (
              <Button variant="secondary" disabled={loading || !!loadError} icon={<UserMinus className="h-4 w-4" />} onClick={() => { setMutationError(''); setUnassigning(selectedOwned) }}>
                Make {selectedOwned.length} unassigned
              </Button>
            )}
            <Button variant="secondary" icon={<UserPlus className="h-4 w-4" />} onClick={() => navigate('/add-candidate')}>
              Add candidate
            </Button>
            {/* Everyone downloads; the server puts only a recruiter's own candidates in their file (Admin and MD get the whole filtered list). */}
            <Button variant="primary" disabled={loading || !!loadError || exporting} icon={<Download className="h-4 w-4" />} onClick={() => void exportExcel()}
              title={isAdminLevel(store.me.role) ? undefined : 'The file holds the candidates assigned to you'}>
              {exporting ? 'Preparing Excel…' : 'Export Excel'}
            </Button>
          </>
        }
      />
      {(failure || mutationError) && !(failure && !loaded) && <p role="alert" className="db-alert">{failure || mutationError}{failure && loaded && ' Showing the last loaded page.'}</p>}
      {mutationError && failure && !loaded && <p role="alert" className="db-alert">{mutationError}</p>}
      {directoryError && <p role="alert" className="db-alert">{directoryError} Recruiter names and stages may be out of date. <Button size="sm" onClick={() => setRefreshToken(value => value + 1)}>Try again</Button></p>}

      {/* The pool counts are for the whole bank (or one recruiter); in "My new candidates" they would disagree with the list, so the cards wait for All candidates. */}
      {!mineNew && <DataBankStats cards={cards} onPress={card => setPool(current => poolAfterCardPress(current, card))} />}

      <Panel flush className="db-panel">
        {store.me.role === 'staff' && (
          <div className="dbt-scope">
            <div className="db-seg" role="group" aria-label="Which candidates to show">
              <button type="button" className={cn('db-seg-btn', mineNew && 'is-on')} aria-pressed={mineNew} onClick={showMyNew}>{MY_NEW_LABEL}</button>
              <button type="button" className={cn('db-seg-btn', !mineNew && 'is-on')} aria-pressed={!mineNew} onClick={showAll}>{ALL_CANDIDATES_LABEL}</button>
            </div>
          </div>
        )}
        <div className="dbt-toolbar">
          <label className="db-search">
            <Search size={15} aria-hidden="true" />
            <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search candidates, phone, email… (commas combine words)" aria-label="Search candidates by name, job title, phone, email, agency, recruiter, skills or resume content. Separate words with commas to match all of them." />
          </label>
          <span className="dbt-sort">
            <Select aria-label="Sort candidates by" value={`${sort.key}:${sort.dir}`} onChange={event => { const [key, dir] = event.target.value.split(':'); setSort({ key, dir: dir as 'asc' | 'desc' }) }}>
              {SORT_OPTIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </span>
          <Button variant="secondary" className="dbt-summary" icon={<ListOrdered aria-hidden="true" />} aria-haspopup="dialog" onClick={() => setSummaryOpen(true)}>Job title summary</Button>
          <button type="button" className="db-refresh" title="Refresh the list" aria-label="Refresh the list" onClick={() => { setSelected([]); setReassigning(null); setRefreshToken(value => value + 1) }}><RefreshCw size={15} /></button>
        </div>

        <DataBankFilters
          me={store.me}
          filters={columnFilters}
          onFilter={setColumnFilter}
          pool={pool}
          onPool={setPool}
          staff={staffFilter}
          onStaff={changeStaff}
          users={store.users}
          skills={skills}
          onSkills={setSkills}
          skillMode={skillMode}
          onSkillMode={setSkillMode}
          skillStatus={skillStatus}
          onSkillStatus={setSkillStatus}
          coverage={coverage}
          moreOpen={moreOpen}
          onMoreToggle={() => setMoreOpen(open => !open)}
          canClear={hasFilters}
          onClear={resetFilters}
        />

        <div className="dbt-subbar">
          <p className="dbt-count tnum" role="status">{searching && !loaded ? 'Searching…' : `${countLine(mineNew, total, onFile)}${busy ? ' · updating…' : ''}`}</p>
          <div className="dbt-subtools">
            {!fit.wide && <button type="button" className="db-refresh" title={allOpen ? 'Collapse every row' : 'Expand every row to see all fields'} aria-label={allOpen ? 'Collapse all rows' : 'Expand all rows'} onClick={() => setExpanded(allOpen ? [] : rows.map(row => row.id))}>{allOpen ? <ChevronsDownUp size={15} /> : <ChevronsUpDown size={15} />}</button>}
            <ColumnMenu columns={allColumns.filter((column) => column.key !== 'actions' && column.key !== 'source')} groups={BANK_GROUPS} shown={fit.keys} choices={columnChoices} onChange={setColumnChoices} hidden={fit.hidden} />
          </div>
        </div>

        <div ref={boxRef} className={cn('db-box', fit.compact && 'is-compact', busy && loaded && 'is-busy')} aria-busy={busy || undefined}>
          {rows.length === 0 ? emptyState : (
            <DbTable
              variant="grid"
              fit={!fit.wide}
              overflow={!fit.fits}
              serialStart={result ? result.page * result.size : 0}
              expandedIds={expanded}
              onToggleExpand={toggleExpand}
              renderExpanded={(candidate) => <DataBankExpanded candidate={candidate} store={store} context={fieldContext} onOpen={openCandidate} onReassign={reassignOne} onEdit={setEditing} />}
              label="Candidates"
              rows={rows}
              columns={columns}
              rowKey={(c) => c.id}
              selectable={selectable}
              selected={selected}
              onSelectedChange={setSelected}
              onRowClick={openCandidate}
              sort={sort}
              onSort={(key) => setSort(current => ({ key, dir: current.key === key && current.dir === 'asc' ? 'desc' : 'asc' }))}
            />
          )}
        </div>
        {rows.length > 0 && <Pager page={result?.page ?? page} pageSize={pageSize} total={total} noun="candidates" onPage={setPage} onPageSize={setPageSize} />}
      </Panel>

      {reassigning && <ReassignCandidatesDialog candidateIds={reassigning} onClose={() => setReassigning(null)} onSaved={() => { setSelected([]); reloadPage() }} />}
      {unassigning && <UnassignCandidatesDialog candidateIds={unassigning} onClose={() => setUnassigning(null)} onSaved={() => { setSelected([]); setRefreshToken(value => value + 1) }} />}
      {editing && <CandidateEditDialog candidate={editing} onClose={() => setEditing(null)} onSaved={() => reloadPage()} />}
      <JobTitleSummaryDrawer open={summaryOpen} query={summaryQuery(filterQuery)} version={`${refreshToken}:${reload.n}`} current={columnFilters.job_title}
        onPick={pickJobTitle} onClose={() => setSummaryOpen(false)} />
    </div>
  )
}
