import { useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import { AlertCircle, ChevronLeft, ChevronRight, Download, Loader2 } from 'lucide-react'
import { Button } from '@/shared/ui/primitives'
import { Sheet } from '@/shared/ui/overlay'
import { SerialCell, SerialHead, serialOf } from '@/shared/ui/table-serial'
import { ExcelButton } from '@/shared/ui/excel-button'
import { collectPages, excelTable, type ExcelColumn } from '@/shared/lib/excel-table'
import { allDrillRows, dailyReportApi, saveCsv } from './daily-report-api'
import { buildCsv, clockTime, cohortLinks, csvFileName, dayInZone, drillHref, drillPeriod, drillWhenHeading, groupDrillChoices, hasStatusGroups, isTaskCandidateDrill, numberText, pageCount, pageRange, shortDay } from './daily-report-view'
import type { DailyQuery, DrillPage, DrillRow } from './daily-report-types'

const PAGE_SIZE = 25
/** Rows per request while the Excel download reads the whole list. */
const EXCEL_PAGE = 100

/** The columns of the list as the drawer shows them, for its Excel download (S.No is added there). */
function drillColumns(metric: string, grouped: boolean, timeZone: string): ExcelColumn<DrillRow>[] {
  const taskCandidate = isTaskCandidateDrill(metric)
  return [
    { header: drillWhenHeading(metric), value: row => `${dayInZone(row.at, timeZone)} ${clockTime(row.at, timeZone)}` },
    { header: 'Name', value: row => `${row.name || 'Unnamed'}${row.kind === 'lead' ? ' (Lead)' : ''}` },
    ...(taskCandidate ? [
      { header: 'Passport No', value: (row: DrillRow) => row.passportNo },
      { header: 'Ref', value: (row: DrillRow) => row.ref },
    ] : []),
    { header: 'Recruiter', value: row => row.staffName },
    { header: 'Client', value: row => row.client },
    { header: 'Job', value: row => row.job },
    ...(grouped ? [{ header: 'Status', value: (row: DrillRow) => row.group }] : []),
    ...(!taskCandidate ? [{ header: 'Detail', value: (row: DrillRow) => row.detail }] : []),
  ]
}

function Who({ row }: { row: DrillRow }) {
  const href = drillHref(row)
  return <>
    {href ? <Link to={href} className="dr-link">{row.name || 'Unnamed'}</Link> : <span>{row.name || 'Unnamed'}</span>}
    {row.kind === 'lead' && <small className="dr-ci is-lead">Lead</small>}
  </>
}

/** The shortest time between two quiet re-reads of the open list. */
export const DRILL_REREAD_MS = 10_000

/** The list behind a number: who, when, and what, one page at a time, with the same list as a CSV. */
/** `version` changes every time the report was read again: the open page is then read again quietly, without a flash. */
export function DrilldownDrawer({ metric, title, query, today, timeZone, version, choices, returnMetric, onChoose, onClose }: { returnMetric?: string; choices: { metric: string; label: string; count?: number | null }[]; onChoose: (metric: string) => void; metric: string | null; title: string; query: DailyQuery; today: string; timeZone: string; version: number; onClose: () => void }) {
  const [page, setPage] = useState(0)
  const [data, setData] = useState<DrillPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [downloading, setDownloading] = useState(false)
  const [retry, setRetry] = useState(0)
  const { from, to, staff, client, all } = query

  useEffect(() => { setPage(0); setData(null) }, [metric, from, to, staff, client, all])
  const seen = useRef('')
  // The report is re-read every few seconds while it is live; the open list is re-read for that at most once per DRILL_REREAD_MS (the first change at once,
  // later ones wait out the gap), so an open drawer does not double the load of the page behind it. Opening, paging or changing the choice always reads now.
  const lastRead = useRef(0)
  const [settled, setSettled] = useState(version)
  useEffect(() => {
    if (version === settled) return undefined
    const wait = Math.max(0, DRILL_REREAD_MS - (Date.now() - lastRead.current))
    const timer = window.setTimeout(() => setSettled(version), wait)
    return () => window.clearTimeout(timer)
  }, [version, settled])
  useEffect(() => {
    if (!metric) { seen.current = ''; return undefined }
    lastRead.current = Date.now()
    const controller = new AbortController()
    const quiet = seen.current === `${metric}|${from}|${to}|${staff}|${client}|${page}`
    seen.current = `${metric}|${from}|${to}|${staff}|${client}|${page}`
    if (!quiet) setLoading(true)
    setError('')
    dailyReportApi.drilldown(metric, { from, to, staff, client, all }, page, PAGE_SIZE, controller.signal)
      .then(result => { if (!controller.signal.aborted) setData(result) })
      .catch(failure => { if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'The list could not be loaded.') })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [metric, from, to, staff, client, all, page, retry, settled])

  const grouped = hasStatusGroups(metric)
  const taskCandidate = isTaskCandidateDrill(metric)
  const drawerTitle = grouped ? title : data?.label || title
  const period = drillPeriod(metric, query, today)
  const description = grouped ? undefined : `${period.label}${data ? ` · ${numberText(data.total)} ${data.total === 1 ? 'entry' : 'entries'}` : ''}`
  const size = data?.pageSize || PAGE_SIZE
  const pages = data ? pageCount(data.total, size) : 1
  const rows = data?.rows ?? []
  const breakdown = Object.entries(data?.outcomes ?? {}).sort(([a, x], [b, y]) => y - x || a.localeCompare(b))
  const outcomeChoices: [string, number][] = [['', breakdown.reduce((sum, [, n]) => sum + n, 0)], ...breakdown]

  const exportRequest = useRef<AbortController | null>(null)
  useEffect(() => () => exportRequest.current?.abort(), [])

  async function downloadAll() {
    if (!metric || !data) return
    setDownloading(true)
    const controller = new AbortController()
    exportRequest.current = controller
    try {
      const collected = await allDrillRows(dailyReportApi, metric, query, data, controller.signal)
      if (controller.signal.aborted) return
      const label = grouped ? `${drawerTitle} ${metric.split(':')[2] || 'All'}` : drawerTitle
      saveCsv(buildCsv(collected, timeZone, metric), csvFileName(label, from, to, period.snapshotDay))
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : 'The file could not be created.')
    } finally { setDownloading(false) }
  }

  /** The whole list (every page, the same filters) as an Excel file named for the list and its period. */
  async function drillExcel() {
    const chosen = metric
    if (!chosen) throw new Error('Choose a list first.')
    const rowsAll = await collectPages(async (index) => {
      const part = await dailyReportApi.drilldown(chosen, { from, to, staff, client, all }, index, EXCEL_PAGE)
      return { rows: part.rows, total: part.total }
    })
    const label = grouped ? `${drawerTitle} ${chosen.split(':')[2] || 'All'}` : drawerTitle
    const when = period.snapshotDay ? `as of ${period.snapshotDay}` : all ? 'all time' : from === to ? from : `${from} to ${to}`
    return excelTable(`${label || 'List'} ${when}.xlsx`, drillColumns(chosen, grouped, timeZone), rowsAll)
  }

  const footer = data && (grouped || data.total > 0 || choices.length > 0)
    ? <div className="dr-drill-foot">
      <span className="dr-drill-range" role="status">{pageRange(data.total, data.page ?? page, size)}</span>
      {pages > 1 && <div className="dr-drill-pager" role="group" aria-label="Pages">
        <Button size="sm" icon={<ChevronLeft size={14} />} disabled={loading || page <= 0} onClick={() => setPage(page - 1)} aria-label="Previous page" />
        <span>Page {page + 1} of {pages}</span>
        <Button size="sm" icon={<ChevronRight size={14} />} disabled={loading || page + 1 >= pages} onClick={() => setPage(page + 1)} aria-label="Next page" />
      </div>}
      <Button size="sm" icon={downloading ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} disabled={downloading || loading} onClick={() => void downloadAll()}>
        {downloading ? 'Preparing…' : data.total > rows.length ? `Download all ${data.total.toLocaleString('en-IN')} (CSV)` : 'Download (CSV)'}
      </Button>
      <ExcelButton size="sm" disabled={loading || !data.total} table={drillExcel} />
    </div>
    : undefined

  return <Sheet open={!!metric} onClose={onClose} title={drawerTitle || 'Details'} description={description} width="xl" footer={footer}>
    <div className="dr-drill" aria-busy={loading}>
      {grouped && metric && data && <div className="dw-views dr-group-pills" role="group" aria-label="Stage status">
        {groupDrillChoices(metric, data.outcomes ?? {}).map(choice => <button key={choice.metric} type="button"
          className={choice.metric === metric ? 'dw-view is-active' : 'dw-view'} aria-pressed={choice.metric === metric}
          onClick={() => onChoose(choice.metric)}>
          <span className="dw-view-name">{choice.label}</span><b className="dw-view-count tnum">{numberText(choice.count)}</b>
        </button>)}
      </div>}
      {!grouped && choices.length > 0 && <div className="rp-seg" role="group" aria-label="Stage status">
        {choices.map(choice => <button key={choice.metric} type="button" aria-pressed={choice.metric === metric}
          className={choice.metric === metric ? 'is-on' : undefined} onClick={() => onChoose(choice.metric)}>
          {choice.label} ({(choice.metric === metric ? data?.total ?? choice.count : choice.count)?.toLocaleString('en-IN') ?? '\u2013'})
        </button>)}
      </div>}
      {!grouped && metric && metric !== 'taskDone:all' && metric !== 'taskLost:all' && data?.outcomes && <section aria-label="Outcome breakdown">
        <div className="flex flex-wrap gap-2" role="group" aria-label="Filter by outcome">
          {outcomeChoices.map(([name, count]) => {
            const base = metric.split(':').slice(0, 2).join(':')
            const target = name ? `${base}:${name}` : base
            return <Button key={target} size="sm" variant={target === metric ? 'primary' : undefined}
              aria-pressed={target === metric} onClick={() => onChoose(target)}>{name || 'All outcomes'} ({numberText(count)})</Button>
          })}
        </div>
      </section>}
      {!grouped && cohortLinks(metric).map(link => <Button key={link.metric} size="sm" onClick={() => onChoose(link.metric)}>{link.label}</Button>)}
      {metric?.startsWith('cohort:') && <div>
        <Button size="sm" onClick={() => onChoose(returnMetric ?? `done:${metric.split(':')[1]}`)}>Back to original list</Button>
      </div>}
      {metric?.startsWith('pending:') && to < today && <p>Incomplete import or transfer history can affect historical stage and recruiter counts.</p>}
      {error && <div className="dr-alert" role="alert"><span><AlertCircle size={15} aria-hidden="true" />{error}</span><button type="button" onClick={() => setRetry(n => n + 1)}>Try again</button></div>}
      {!data && loading && <div className="dr-drill-skel" role="status" aria-label="Loading the list">{[0, 1, 2, 3, 4, 5].map(i => <i key={i} />)}</div>}
      {data && data.total === 0 && !loading && <div className="dr-empty-note is-block" role="status"><strong>Nothing in this list</strong></div>}
      {data && rows.length > 0 && <div className={loading ? 'dr-drill-scroll is-stale' : 'dr-drill-scroll'}>
        <table className="dr-drill-table">
          <caption className="dr-sr">{drawerTitle}</caption>
          <thead><tr>
            <SerialHead /><th scope="col">{metric ? drillWhenHeading(metric) : 'When'}</th><th scope="col">Name</th>
            {taskCandidate && <><th scope="col">Passport No</th><th scope="col">Ref</th></>}
            <th scope="col">Recruiter</th><th scope="col">Client</th><th scope="col">Job</th>
            {grouped && <th scope="col">Status</th>}
            {!taskCandidate && <th scope="col">Detail</th>}
          </tr></thead>
          <tbody>{rows.map((row, index) => <tr key={`${row.at}-${row.candidateId ?? row.leadId ?? index}-${index}`}>
            <SerialCell n={serialOf(index, data.page ?? page, size)} />
            <td data-label={metric ? drillWhenHeading(metric) : "When"} className="dr-when"><b>{clockTime(row.at, timeZone)}</b><small>{shortDay(dayInZone(row.at, timeZone))}</small></td>
            <td data-label="Name" className="dr-who"><Who row={row} /></td>
            {taskCandidate && <>
              <td data-label="Passport No">{row.passportNo || '–'}</td>
              <td data-label="Ref">{row.ref || '–'}</td>
            </>}
            <td data-label="Recruiter">{row.staffName}</td>
            <td data-label="Client">{row.client || '–'}</td>
            <td data-label="Job">{row.job || '–'}</td>
            {grouped && <td data-label="Status">{row.group}</td>}
            {!taskCandidate && <td data-label="Detail" className="dr-detail">{row.detail || '–'}</td>}
          </tr>)}</tbody>
        </table>
      </div>}
    </div>
  </Sheet>
}
