import { useEffect, useMemo, useState } from 'react'
import { Search } from 'lucide-react'
import { api } from '@/shared/api/client'
import { cn } from '@/shared/lib/cn'
import { EmptyState } from '@/shared/ui/display'
import { ExcelButton } from '@/shared/ui/excel-button'
import { Sheet } from '@/shared/ui/overlay'
import { Button } from '@/shared/ui/primitives'
import { LeadsSkeleton } from '@/features/leads/components/leads-skeleton'
import { DbTable, leadingWidth, useElementWidth, type DbColumn } from '@/features/candidates/components/db-table'
import { fitColumns } from '@/features/candidates/components/column-fit'
import { JOB_TITLE_SUMMARY_PATH, isCurrentRow, summaryExcel, summaryRows, type JobTitleSummary, type SummaryRow } from '@/features/candidates/job-title-summary'
import '@/styles/job-title-summary.css'

/** Room the table keeps for S.No before it sizes its two columns. */
const LEADING = leadingWidth({ serial: true })
const isTotal = (row: SummaryRow) => row.kind === 'total'

const ROW_HINT: Partial<Record<SummaryRow['kind'], string>> = {
  title: 'List the candidates with exactly this job title',
  others: 'List the candidates with no job title',
}

/** Job title: a usual title on one line, longer ones wrap at spaces. Total resumes: its heading in full, fixed, so the title takes the rest. */
export const SUMMARY_COLUMNS: DbColumn<SummaryRow>[] = [
  { key: 'title', header: 'Job title', width: 150, align: 'center', render: (row) => (
    <>
      <span className={cn('jts-title', row.kind === 'title' && 'is-link')} title={ROW_HINT[row.kind]}>{row.title}</span>
      {row.category && <small className="jts-category">{row.category}</small>}
      {row.industries?.length ? <small className="jts-category">Industry ? {row.industries.join(', ')}</small> : null}
      {row.sectors?.length ? <small className="jts-category">Sector ? {row.sectors.join(', ')}</small> : null}
    </>
  ) },
  { key: 'count', header: 'Total resumes', width: 112, align: 'center', fixed: true, render: (row) => <span className="jts-count tnum">{row.count.toLocaleString()}</span> },
]

/** The summary as a CRM table with a bold, unnumbered total. */
export function JobTitleSummaryTable({ rows, current, searchActive = false, onPick }: { rows: SummaryRow[]; current?: string; searchActive?: boolean; onPick: (row: SummaryRow) => void }) {
  const [boxRef, boxWidth] = useElementWidth<HTMLDivElement>()
  const fit = useMemo(() => fitColumns(SUMMARY_COLUMNS, boxWidth, {}, LEADING), [boxWidth])
  return (
    <div ref={boxRef} className="db-box jts-box">
      <DbTable<SummaryRow>
        variant="grid" fit overflow={!fit.fits} serialStart={0} unnumbered={isTotal}
        label="Job title summary" rows={rows} columns={SUMMARY_COLUMNS} rowKey={(row) => row.key} onRowClick={onPick} canOpenRow={row => row.count > 0 && (!searchActive || row.kind !== 'total')}
        rowClassName={(row) => cn(isTotal(row) && 'jts-total', isCurrentRow(row, current) && 'jts-current')}
      />
    </div>
  )
}

interface Props {
  open: boolean
  /** The Data Bank list's query through summaryQuery(): its search and filters, without the sort. */
  query: string
  /** Changes when the Data Bank reloads (a live event, Refresh): an open summary counts again. */
  version: string
  /** The list's job title filter now, so the row it names is marked. */
  current?: string
  onPick: (row: SummaryRow) => void
  onClose: () => void
}

/**
 * The Job Title-wise Resume Summary in a drawer: resumes per job title for the Data Bank's current search and filters, with an Excel
 * of the same rows. A click on a row closes it and lists exactly that row's candidates. A summary of another search is never shown:
 * it waits for its own, while a reload of the same search keeps the figures on screen.
 */
export function JobTitleSummaryDrawer({ open, query, version, current, onPick, onClose }: Props) {
  const [answer, setAnswer] = useState<{ query: string; data: JobTitleSummary } | null>(null)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [search, setSearch] = useState('')
  useEffect(() => {
    if (!open) return
    const controller = new AbortController()
    setLoading(true); setError('')
    api.get<JobTitleSummary>(`${JOB_TITLE_SUMMARY_PATH}?${query}`, { signal: controller.signal })
      .then(data => { if (!controller.signal.aborted) setAnswer({ query, data }) })
      .catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'We could not count the job titles. Please try again.') })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [open, query, version, attempt])
  const data = answer?.query === query ? answer.data : null
  const rows = useMemo(() => (data ? summaryRows(data, search) : []), [data, search])
  const searchActive = Boolean(search.trim())
  const close = () => { setSearch(''); onClose() }
  const pick = (row: SummaryRow) => { setSearch(''); onPick(row) }

  let body
  if (error && !data) body = <EmptyState title="We could not load the job title summary" description={error} action={<Button variant="primary" onClick={() => setAttempt(value => value + 1)}>Try again</Button>} />
  else if (!data) body = <LeadsSkeleton rows={6} columns={3} label="Counting job titles…" />
  else if (data.total === 0) body = <EmptyState title="No candidates to count" description="Nobody in the Data Bank matches the current search and filters." />
  else if (!rows.length) body = <EmptyState title="No matching job titles or categories" action={<Button onClick={() => setSearch('')}>Clear search</Button>} />
  else body = <JobTitleSummaryTable rows={rows} current={current} searchActive={searchActive} onPick={pick} />

  const titles = rows.filter(row => row.kind === 'title').length
  const total = rows.at(-1)?.count ?? 0
  return (
    <Sheet open={open} onClose={close} title="Job title summary"
      footer={(
        <>
          <p className="jts-sum tnum" role="status">
            {data ? `${titles.toLocaleString()} ${titles === 1 ? 'job title' : 'job titles'} · ${total.toLocaleString()} ${total === 1 ? 'resume' : 'resumes'}${loading ? ' · updating…' : ''}` : loading ? 'Counting…' : ''}
          </p>
          <ExcelButton table={() => summaryExcel(rows)} disabled={total === 0} />
        </>
      )}>
      <div className={cn('jts', loading && data && 'is-busy')} aria-busy={loading || undefined}>
        <label className="db-search jts-search">
          <Search size={15} aria-hidden="true" />
          <input type="search" value={search} onChange={event => setSearch(event.target.value)} placeholder="Search job titles or categories" aria-label="Search job titles or categories" />
        </label>
        {error && data && <p role="alert" className="db-alert">{error} Showing the last figures.</p>}
        {body}
      </div>
    </Sheet>
  )
}
