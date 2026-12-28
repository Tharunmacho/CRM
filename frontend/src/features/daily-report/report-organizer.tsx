import { useState } from 'react'
import { useReportData } from '@/features/reports/report-api'
import { sheetApi, type Report } from '@/screens/todos/sheet-api'
import { TodoReportLines } from '@/screens/todos/todo-report-lines'
import { downloadApiFile } from '@/shared/api/download'
import { compareStaffOrder } from '@/shared/model/staff-order'
import { useStore } from '@/shared/state/crm-store'
import { Button } from '@/shared/ui/primitives'
import { SerialCell, SerialHead } from '@/shared/ui/table-serial'
import { ScrollEdges } from '@/screens/tasks/daily-table'
import '@/styles/todo-sheet.css'

const ORGANIZER_TOPICS = ['todos']

export function OrganizerWorkPanel({ period, staff, timeZone }: {
  period: { from: string; to: string }; staff: string; timeZone: string
}) {
  const store = useStore()
  const who = store.can('all_reports') ? staff || 'all' : store.me.id
  const { from, to } = period
  const session = `${store.me.id}:${store.me.role}`
  const [expanded, setExpanded] = useState(false)
  const summaryPath = sheetApi.reportPath(from, to, who, false)
  const { data, error, refresh } = useReportData<Report>(summaryPath, session, '', ORGANIZER_TOPICS)
  const details = useReportData<Report>(expanded && data?.summary.totals.total ? sheetApi.reportPath(from, to, who) : null, session, '', ORGANIZER_TOPICS)
  const people = (data?.summary.byEmployee ?? []).filter(person => person.total > 0).sort(compareStaffOrder)
  const [exporting, setExporting] = useState(false)
  const [exportError, setExportError] = useState('')
  // The API path has no /api prefix: downloadApiFile adds it and sends the session (a plain link opened a "page not found").
  const exportFile = async () => {
    setExporting(true); setExportError('')
    try { await downloadApiFile(sheetApi.sheetsPath(from, to, who), `to-do-${from}${from === to ? '' : '-to-' + to}.xlsx`) }
    catch (failure) { setExportError(failure instanceof Error ? failure.message : 'The file could not be created.') }
    finally { setExporting(false) }
  }

  return <section className="dw-panel dwm-panel rp-panel" aria-label="To Do work" aria-busy={!data && !error || undefined}>
    <div className="dw-panel-head">
      <div><h2>To Do work</h2></div>
      {data && people.length > 0 && <div className="dwb-head-tools">
        <Button size="sm" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? 'Hide entries' : 'View entries'}</Button>
        <button type="button" className="rp-link" onClick={() => void exportFile()} disabled={exporting}>{exporting ? 'Preparing…' : 'Excel'}</button>
      </div>}
    </div>
    {exportError && <p className="dwb-none" role="alert">{exportError} <button type="button" className="rp-link" onClick={() => void exportFile()}>Try again</button></p>}
    {error ? <p className="dwb-none" role="alert">{error} <button type="button" className="rp-link" onClick={refresh}>Try again</button></p>
      : !data ? <p className="dwb-none" role="status">Loading To Do work…</p>
        : people.length === 0 ? <p className="dwb-none">No To Do entries in this period.</p>
          : <ScrollEdges label="To Do work by employee">
            <table className="dwr-table dwm-table" style={{ minWidth: 460 }}>
              <thead><tr><SerialHead /><th scope="col" className="dwr-name-head">Employee</th><th scope="col">Completed</th><th scope="col">Pending</th><th scope="col">Total</th></tr></thead>
              <tbody>{people.map((person, index) => <tr key={person.id} className="dwm-row">
                <SerialCell n={index + 1} /><th scope="row" className="dwr-name">{person.name}</th>
                <td className="is-num">{person.completed}</td><td className="is-num">{person.pending}</td><td className="is-num">{person.total}</td>
              </tr>)}</tbody>
            </table>
          </ScrollEdges>}
    {expanded && people.length > 0 && (details.error
      ? <p className="dwb-none" role="alert">{details.error} <button type="button" className="rp-link" onClick={details.refresh}>Try again</button></p>
      : details.data
        ? <TodoReportLines data={details.data} timeZone={timeZone} show="all" showPerson showDate hideEmpty />
        : <p className="dwb-none" role="status">Loading entries…</p>)}
  </section>
}
