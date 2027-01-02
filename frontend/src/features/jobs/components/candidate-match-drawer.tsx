import { useEffect, useRef, useState } from 'react'
import { canWorkCandidate } from '@/features/candidates/candidate-access'
import { RefreshCw } from 'lucide-react'
import { excelFileName } from '@/shared/lib/excel-table'
import { DataTable } from '@/shared/ui/table'
import { ExcelButton } from '@/shared/ui/excel-button'
import { dataTableExcel } from '@/shared/ui/table-excel'
import { matchResultColumns } from './match-result-columns'
import { allMatchCandidates, fetchMatchPage, matchQuery, type MatchResult } from '@/features/jobs/match-results'
import { useStore } from '@/shared/state/crm-store'
import { EmptyState } from '@/shared/ui/display'
import { Button, Field, Input, SearchInput, Select } from '@/shared/ui/primitives'
import { Sheet } from '@/shared/ui/overlay'
import { SuggestInput } from '@/shared/ui/suggest-input'
import { normalizedSkills, skillKey } from '@/features/candidates/candidate-skills'
import { useSkillFacets } from '@/features/candidates/use-skill-facets'
import type { CandidateMatchFilters } from '@/features/jobs/candidate-matching'
import { DialogMark } from '@/features/master-data/components/dialog-mark'
import '@/styles/jobs.css'

const emptyFilters: CandidateMatchFilters = { designation: '', minExperience: '', passport: 'any', owner: 'all', location: '', skills: [], skillMode: 'all' }

export function CandidateMatchDrawer({ onClose, orderId }: { onClose: () => void; orderId: string }) {
  const store = useStore()
  const order = store.order(orderId)!
  const designation = store.designation(order.designationId)!
  const [query, setQuery] = useState('')
  const [filters, setFilters] = useState<CandidateMatchFilters>({ ...emptyFilters, designation: designation.title })
  const [picked, setPicked] = useState<string[]>([])
  const [page, setPage] = useState(0)
  const [revision, setRevision] = useState(0)
  const [snapshot, setSnapshot] = useState<{ key: string; data: MatchResult } | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [refreshNeeded, setRefreshNeeded] = useState(false)
  const coverage = useSkillFacets('matchable=true', revision)
  const scope = matchQuery(orderId, query, filters)
  const snapshotKey = `${store.me.id}:${scope}:${page}:${revision}`
  const exportRequest = useRef<AbortController | null>(null)
  useEffect(() => () => exportRequest.current?.abort(), [scope, store.me.id])
  useEffect(() => {
    const controller = new AbortController()
    setLoading(true); setLoadError('')
    const timer = window.setTimeout(() => {
      void fetchMatchPage(scope, page, 20, controller.signal)
        .then(data => { if (!controller.signal.aborted) setSnapshot({ key: snapshotKey, data }) })
        .catch(cause => { if (!controller.signal.aborted) setLoadError(cause instanceof Error ? cause.message : 'We could not load candidates. Please try again.') })
        .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    }, 250)
    return () => { window.clearTimeout(timer); controller.abort() }
  }, [scope, page, snapshotKey])
  const result = snapshot?.key === snapshotKey ? snapshot.data : null
  const ready = !!result && !loading && !loadError
  const requirements = result?.requirements ?? snapshot?.data.requirements
  const orderOpen = (requirements?.orderStatus ?? order.status) === 'open'
  const facets = coverage.data?.skills ?? []
  const workable = ready ? result.items.filter(candidate => canWorkCandidate(store.me, candidate)) : []
  const selected = picked.filter(id => workable.some(candidate => candidate.id === id))
  const allOnPage = workable.length > 0 && workable.every(candidate => selected.includes(candidate.id))
  const resetSelection = () => { setPicked([]); setPage(0) }
  const set = <K extends keyof CandidateMatchFilters>(key: K, value: CandidateMatchFilters[K]) => {
    setFilters(current => ({ ...current, [key]: value })); resetSelection()
  }
  const refresh = async () => {
    if (saving) return
    setSaving(true); setError(''); setPicked([])
    try { await store.refresh({ keepCurrent: true }); setRefreshNeeded(false) }
    catch (cause) { setError(cause instanceof Error ? cause.message : 'We could not refresh the list. Please try again.') }
    finally { setRevision(value => value + 1); setSaving(false) }
  }
  const matchSelected = async () => {
    if (saving || !selected.length || !orderOpen) return
    setSaving(true); setError('')
    const failed: string[] = []
    let failureMessage = '', needsRefresh = false
    for (const candidateId of selected) {
      if (!store.isCurrentSession()) return
      try {
        const committed = await store.mapCandidate(candidateId, orderId)
        if (!store.isCurrentSession() || !committed) return
        needsRefresh = !committed.refreshed
      } catch (cause) {
        if (!store.isCurrentSession()) return
        failed.push(candidateId)
        failureMessage = cause instanceof Error ? cause.message : 'Please try again.'
      }
    }
    setPicked(failed); setSaving(false); setRefreshNeeded(needsRefresh)
    setRevision(value => value + 1)
    if (failed.length) setError(`${selected.length - failed.length} matched. ${failed.length} could not be matched. ${failureMessage}`)
    else if (needsRefresh) setError('Candidates were matched. Refresh the list to see them on the job.')
    else onClose()
  }

  const columns = matchResultColumns({
    me: store.me, recruiter: candidate => store.user(candidate.ownerId)?.name,
    selected, disabled: saving || !orderOpen,
    toggle: id => setPicked(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id]),
  })
  const exportMatches = async () => {
    const controller = new AbortController()
    exportRequest.current = controller
    const rows = await allMatchCandidates(scope, controller.signal)
    controller.signal.throwIfAborted()
    return dataTableExcel(excelFileName(`${designation.title} - ${store.company(order.companyId)?.name ?? 'Job'} matches`), columns, rows, 'Candidate matches')
  }

  const requirementSkills = requirements?.skills ?? designation.requiredSkills
  const requirementYears = requirements?.minExperience ?? designation.minExperience

  return <Sheet open onClose={() => { if (!saving) onClose() }} width="xl" title="Match candidates to this job"
    description={`${designation.title} · ${store.company(order.companyId)?.name}`}
    footer={<div className="flex w-full flex-wrap items-center justify-end gap-2">
      <p className="mr-auto w-full text-sm text-ink-500 sm:w-auto">{selected.length} selected · {ready ? result.total : '…'} candidates found</p>
      <Button variant="ghost" disabled={saving} onClick={onClose}>Cancel</Button>
      <Button variant="primary" disabled={!selected.length || saving || !ready || !orderOpen} onClick={() => void matchSelected()}>{saving ? 'Please wait…' : `Match ${selected.length || ''} and start Stage 1`}</Button>
    </div>}>
    <div className="jv-match jv-form"><DialogMark /><section className="jv-match-needs" aria-label="Job requirements">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div><h3>What this job needs</h3><p className="mt-1 text-sm">{requirements?.title ?? designation.title} · {requirementYears > 0 ? `at least ${requirementYears} years of experience` : 'any experience'}</p></div>
        <Button size="sm" icon={<RefreshCw className="h-4 w-4" />} disabled={saving} onClick={() => void refresh()}>Refresh results</Button>
      </div>
      <div className="mt-3 flex flex-wrap gap-2">{requirementSkills.map(skill => <span key={skillKey(skill)} className="jv-match-skill">{skill}</span>)}</div>
      <p className="mt-3 text-sm">Compare the skills saved on each candidate below. "Skills not on profile" means the skill is not recorded. Check with the candidate before you decide.</p>
    </section>
    <fieldset disabled={saving} className="min-w-0 border-b border-rule-soft p-5">
      <SearchInput value={query} onChange={value => { setQuery(value); resetSelection() }} placeholder="Search by name, phone, email, skill or resume text" />
      <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <Field label="Job title" hint="Leave empty to include all job titles."><SuggestInput value={filters.designation} onChange={value => set('designation', value)} options={normalizedSkills(store.designations.map(item => item.title))} placeholder="Any job title" /></Field>
        <Field label="Minimum experience (years)"><Input type="number" min="0" max="100" step="0.5" value={filters.minExperience} onChange={event => set('minExperience', event.target.value)} placeholder="Any experience" /></Field>
        <Field label="Current location"><Input value={filters.location} onChange={event => set('location', event.target.value)} placeholder="City or place" /></Field>
        <Field label="Recruiter"><Select value={filters.owner} onChange={event => set('owner', event.target.value)}><option value="all">Anyone</option>{store.users.filter(user => user.active).map(user => <option key={user.id} value={user.id}>{user.name}</option>)}</Select></Field>
        <Field label="Passport"><Select value={filters.passport} onChange={event => set('passport', event.target.value as CandidateMatchFilters['passport'])}><option value="any">Any</option><option value="present">Has a passport</option><option value="missing">No passport</option></Select></Field>
        <Field label="Skills"><Select value="" disabled={coverage.loading || !!coverage.error} onChange={event => { if (event.target.value) set('skills', normalizedSkills([...filters.skills, event.target.value])) }}><option value="">Add a skill</option>{facets.filter(facet => !filters.skills.some(skill => skillKey(skill) === facet.key)).map(facet => <option key={facet.key} value={facet.label}>{facet.label} ({facet.count})</option>)}</Select></Field>
      </div>
      {coverage.error && <p role="alert" className="mt-3 text-sm text-stamp-700">{coverage.error} <button type="button" className="underline" onClick={coverage.refresh}>Try again</button></p>}
      {filters.skills.length > 0 && <div className="mt-4 flex flex-wrap gap-2">
        <Select className="w-full sm:w-auto" aria-label="Skill match rule" value={filters.skillMode} onChange={event => set('skillMode', event.target.value as 'all' | 'any')}><option value="all">Must have all these skills</option><option value="any">Must have any of these skills</option></Select>
        {filters.skills.map(skill => <Button size="sm" key={skillKey(skill)} aria-label={`Remove ${skill} filter`} onClick={() => set('skills', filters.skills.filter(value => skillKey(value) !== skillKey(skill)))}>{skill} ×</Button>)}
      </div>}
      <div className="mt-4 flex flex-wrap gap-2">
        <Button size="sm" onClick={() => { setFilters(current => ({ ...current, designation: requirements?.title ?? designation.title, minExperience: String(requirements?.minExperience ?? designation.minExperience), skills: requirements?.skills ?? designation.requiredSkills, skillMode: 'all' })); resetSelection() }}>Use what this job needs</Button>
        <Button size="sm" variant="ghost" onClick={() => { setFilters(emptyFilters); setQuery(''); resetSelection() }}>Clear filters</Button>
      </div>
    </fieldset>
    <div className="jv-match-bar">
      <span><strong>{coverage.loading ? '…' : coverage.data?.total ?? '—'}</strong> candidates available. Candidates already on a job or travelled are not shown. Each candidate needs an active recruiter.</span>
      <ExcelButton size="sm" table={exportMatches} disabled={saving || !ready || !result.total} />
      {ready && result.items.length > 0 && orderOpen &&
        <Button size="sm" disabled={saving || !workable.length} onClick={() => setPicked(allOnPage ? [] : workable.map(candidate => candidate.id))}>
          {allOnPage ? 'Clear selection' : 'Select all on this page'}
        </Button>}
    </div>
    {!orderOpen && <p role="status" className="border-b border-amber-100 bg-amber-50 px-5 py-3 text-sm text-amber-700">This job is {requirements?.orderStatus.replace('_', ' ')}. Set it to Open before you match candidates.</p>}
    {error && <div role="alert" className="bg-stamp-50 p-5 text-sm text-stamp-700">{error}{refreshNeeded && <Button className="mt-3" disabled={saving} onClick={() => void refresh()}>Refresh list</Button>}</div>}
    {loadError ? <div className="space-y-3 p-5"><p role="alert" className="text-sm text-stamp-700">{loadError}</p><Button disabled={saving} onClick={() => setRevision(value => value + 1)}>Try again</Button></div>
      : !ready ? <p role="status" className="p-8 text-center text-ink-500">Looking for candidates…</p>
      : result.items.length === 0 ? <EmptyState title="No candidates match these filters" description="Change or clear the filters. A candidate needs an active recruiter and must not be on another job." />
      : <fieldset disabled={saving} className="jv-match-table tb-blue" aria-label="Eligible candidate matches">
        <DataTable compact stackBelow={false} rows={result.items} columns={columns} rowKey={candidate => candidate.id}
          rowClassName={candidate => selected.includes(candidate.id) ? 'is-picked' : undefined}
          pageSize={result.pageSize} server={{ page: result.page, total: result.total, onPageChange: next => { setPicked([]); setPage(next) } }} />
      </fieldset>}
    </div>
  </Sheet>
}
