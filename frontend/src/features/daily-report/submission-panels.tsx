import { useEffect, useState } from 'react'
import { AlertCircle, ChevronLeft, ChevronRight } from 'lucide-react'
import { Button } from '@/shared/ui/primitives'
import { Sheet } from '@/shared/ui/overlay'
import { SerialCell, SerialHead, serialOf } from '@/shared/ui/table-serial'
import { ExcelButton } from '@/shared/ui/excel-button'
import { collectPages, excelTable, type ExcelColumn } from '@/shared/lib/excel-table'
import { dailyReportApi } from './daily-report-api'
import { ApiError } from '@/shared/api/client'
import {
  changedSinceText, clockTime, DAILY_ORDER, dailyLabel, dayLabel, excerpt, figuresLine, isOutdatedServer, numberText, pageCount, pageRange, rangeLabel, shortDay,
} from './daily-report-view'
import type { DailyQuery, HistoryPage, HistoryRow, StaffRow } from './daily-report-types'

/** The most rows the history endpoint gives in one request (page_size 1-100): an Excel download reads the list in pages this size. */
const EXCEL_PAGE = 100

/**
 * The submitted-reports list as an Excel file: the columns on screen, with the whole note and every figure (the screen shortens both to fit a
 * row). The day is the plain date, so the file sorts and filters by it.
 */
function historyColumns(timeZone: string): ExcelColumn<HistoryRow>[] {
  return [
    { header: 'Day', value: row => row.date },
    { header: 'Name', value: row => row.staffName },
    { header: 'Submitted', value: row => clockTime(row.submittedAt, timeZone) },
    { header: 'Note', value: row => (row.note ?? '').trim() },
    { header: 'Key figures', value: row => figuresLine(row.figures, DAILY_ORDER.length) },
  ]
}

/**
 * Who submitted, when, their note and the figures they submitted: opened by a "Submitted" pill in the table. A quiet line says
 * so when the numbers moved after the report was sent.
 */
export function SubmissionPanel({ row, day, today, timeZone, onClose }: { row: StaffRow | null; day: string; today: string; timeZone: string; onClose: () => void }) {
  const changes = row ? changedSinceText(row) : ''
  const time = row ? clockTime(row.submittedAt, timeZone) : ''
  // The figures table as an Excel file: the same three columns (S.No is added by the download).
  const figuresExcel = () => {
    if (!row) throw new Error('Open a report first.')
    const report = row
    return excelTable(`${report.name} report ${day}.xlsx`, [
      { header: 'Figure', value: (key: typeof DAILY_ORDER[number]) => dailyLabel(key, false) },
      { header: 'Submitted', value: key => report.submittedFigures?.[key] ?? 0 },
      { header: 'Now', value: key => key === 'interviewsOnline' ? report.interviewsOnline ?? 0 : report.metrics[key] ?? 0 },
    ], [...DAILY_ORDER])
  }
  const footer = row?.submittedFigures ? <div className="dr-drill-foot is-end"><ExcelButton size="sm" table={figuresExcel} /></div> : undefined
  return <Sheet open={!!row} onClose={onClose} title={row ? `${row.name}'s report` : 'Report'} description={row ? `${dayLabel(day, today)}${time ? ` · submitted at ${time}` : ''}` : undefined} width="md" footer={footer}>
    {row && <div className="dr-drill">
      <section className="dr-block">
        <h3>Note</h3>
        {row.note ? <p className="dr-note-text">{row.note}</p> : <p className="dr-muted">No note was added.</p>}
      </section>
      <section className="dr-block">
        <h3>Figures submitted</h3>
        {row.submittedFigures
          ? <div className="dr-drill-scroll"><table className="dr-drill-table dr-mini">
            <thead><tr><SerialHead /><th scope="col">Figure</th><th scope="col" className="dr-num">Submitted</th><th scope="col" className="dr-num">Now</th></tr></thead>
            <tbody>{DAILY_ORDER.map((key, index) => {
              const sent = row.submittedFigures?.[key] ?? 0
              const now = key === 'interviewsOnline' ? row.interviewsOnline ?? 0 : row.metrics[key] ?? 0
              return <tr key={key}><SerialCell n={index + 1} /><th scope="row">{dailyLabel(key, false)}</th><td className="dr-num" data-label="Submitted">{numberText(sent)}</td><td className={now !== sent ? 'dr-num is-changed' : 'dr-num'} data-label="Now">{numberText(now)}</td></tr>
            })}</tbody>
          </table></div>
          : <p className="dr-muted">The figures of this report were not kept.</p>}
        {changes && <p className="dr-muted" role="status">{changes}.</p>}
      </section>
    </div>}
  </Sheet>
}

/** Every submitted report in the period, newest first, a page at a time: date, who, when, a note excerpt and the key figures. */
export function HistoryDrawer({ open, query, today, timeZone, version, onClose }: { open: boolean; query: DailyQuery; today: string; timeZone: string; version: number; onClose: () => void }) {
  const [page, setPage] = useState(0)
  const [data, setData] = useState<HistoryPage | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const { from, to, staff, client, all } = query
  useEffect(() => { setPage(0); setData(null) }, [open, from, to, staff, client, all])
  useEffect(() => {
    if (!open) return undefined
    const controller = new AbortController()
    setLoading(true); setError('')
    dailyReportApi.history({ from, to, staff, client, all }, page, 25, controller.signal)
      .then(result => { if (!controller.signal.aborted) setData(result) })
      .catch(failure => {
        if (controller.signal.aborted) return
        const status = failure instanceof ApiError ? failure.status : undefined
        setError(isOutdatedServer(status) ? 'This list needs the latest server version.' : failure instanceof Error ? failure.message : 'The list could not be loaded.')
      })
      .finally(() => { if (!controller.signal.aborted) setLoading(false) })
    return () => controller.abort()
  }, [open, from, to, staff, client, all, page, version])
  const size = data?.pageSize || 25
  const pages = data ? pageCount(data.total, size) : 1
  /** Every submitted report of the period (every page, the same filters) as an Excel file named for the period. */
  async function historyExcel() {
    const rows = await collectPages(async (index) => {
      const part = await dailyReportApi.history({ from, to, staff, client, all }, index, EXCEL_PAGE)
      return { rows: part.rows, total: part.total }
    }, { keyOf: row => `${row.date}-${row.staffId}` })
    const when = all ? 'all time' : from === to ? from : `${from} to ${to}`
    return excelTable(`Submitted reports ${when}.xlsx`, historyColumns(timeZone), rows)
  }
  const footer = data && data.total > 0
    ? <div className="dr-drill-foot">
      <span className="dr-drill-range" role="status">{pageRange(data.total, data.page ?? page, size)}</span>
      <div className="dr-drill-pager" role="group" aria-label="Pages">
        <Button size="sm" icon={<ChevronLeft size={14} />} disabled={loading || page <= 0} onClick={() => setPage(page - 1)} aria-label="Previous page" />
        <span>Page {page + 1} of {pages}</span>
        <Button size="sm" icon={<ChevronRight size={14} />} disabled={loading || page + 1 >= pages} onClick={() => setPage(page + 1)} aria-label="Next page" />
      </div>
      <ExcelButton size="sm" disabled={loading || !data.total} table={historyExcel} />
    </div>
    : undefined
  return <Sheet open={open} onClose={onClose} title="Submitted reports" description={query.all ? "All time" : rangeLabel(from, to, today)} width="xl" footer={footer}>
    <div className="dr-drill" aria-busy={loading}>
      {error && <div className="dr-alert" role="alert"><span><AlertCircle size={15} aria-hidden="true" />{error}</span></div>}
      {!data && loading && <div className="dr-drill-skel" role="status" aria-label="Loading the list">{[0, 1, 2, 3, 4].map(i => <i key={i} />)}</div>}
      {data && data.total === 0 && <div className="dr-empty-note" role="status"><strong>No reports submitted</strong><p>Nobody has submitted a report in this period.</p></div>}
      {data && data.rows.length > 0 && <div className="dr-drill-scroll">
        <table className="dr-drill-table">
          <caption className="dr-sr">Submitted reports</caption>
          <thead><tr><SerialHead /><th scope="col">Day</th><th scope="col">Name</th><th scope="col">Submitted</th><th scope="col">Note</th><th scope="col">Key figures</th></tr></thead>
          <tbody>{data.rows.map((row, index) => <tr key={`${row.date}-${row.staffId}`}>
            <SerialCell n={serialOf(index, data.page ?? page, size)} />
            <td className="dr-when" data-label="Day"><b>{shortDay(row.date)}</b></td>
            <td className="dr-who" data-label="Name">{row.staffName}</td>
            <td className="dr-when" data-label="Submitted"><b>{clockTime(row.submittedAt, timeZone)}</b></td>
            <td className="dr-detail" data-label="Note">{excerpt(row.note) || '–'}</td>
            <td className="dr-detail" data-label="Key figures">{figuresLine(row.figures)}</td>
          </tr>)}</tbody>
        </table>
      </div>}
    </div>
  </Sheet>
}
