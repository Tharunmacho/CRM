import { useId, type CSSProperties } from 'react'
import { cn } from '@/shared/lib/cn'
import { SerialCell, SerialCol, SerialHead } from '@/shared/ui/table-serial'
import type { Report } from './sheet-api'
import { dayText, sectionLines, shownValue, stampTime, passesShow, type ShowFilter, type SheetColumn, type SheetLine } from './sheet-model'

function LineRow({ line, n, columns, timeZone, showPerson, showDate, earlier }: { line: SheetLine; n: number; columns: SheetColumn[]; timeZone: string; showPerson: boolean; showDate: boolean; earlier: boolean }) {
  const done = line.status === 'completed'
  const worked = line.completedAt && done
    ? `Completed by ${line.completedByName || 'someone'}, ${stampTime(line.completedAt, timeZone)}`
    : `${line.updatedByName || line.createdByName || 'Someone'}, ${stampTime(line.updatedAt, timeZone)}`
  return <tr className={cn(done && 'is-done', line.overdue && 'is-overdue')}>
    <SerialCell n={n} />
    {showPerson && <td data-label="Employee">{line.ownerName}</td>}
    {showDate && <td data-label="Date">{dayText(line.workDate, false)}{line.carried && <span className="td-carried is-inline">Carried</span>}</td>}
    {columns.map(column => <td key={column.id} className="is-text" data-label={column.name}>{shownValue(column, line.cells[column.id] ?? '') || '—'}</td>)}
    {earlier && <td className="is-text" data-label="Earlier entry">{Object.values(line.legacy ?? {}).filter(Boolean).join(' · ') || '—'}</td>}
    <td className="td-status-cell" data-label="Status">
      <span className={cn('td-pill', done ? 'is-completed' : line.overdue ? 'is-overdue' : 'is-pending')} title={line.overdue && !done ? 'Pending and overdue' : undefined}>{done ? 'Completed' : line.overdue ? 'Overdue' : 'Pending'}</span>
      <small className="td-worked">{worked}</small>
    </td>
  </tr>
}

export function TodoReportLines({ data, timeZone, show, showPerson, showDate, hideEmpty = false }: {
  data: Report; timeZone: string; show: ShowFilter; showPerson: boolean; showDate: boolean; hideEmpty?: boolean
}) {
  const prefix = useId()
  return <div className="td-stack td-report-stack">
    {data.sections.map((section, index) => {
      const lines = sectionLines(data.rows, section.key).filter(line => passesShow(line.status, show))
      if (hideEmpty && !lines.length) return null
      const sums = data.summary.bySection.find(item => item.key === section.key)
      const mine = data.columns[section.key] ?? []
      const earlier = lines.some(line => !!line.legacy)
      const reportColumns = mine.length + Number(earlier) + Number(showPerson) + Number(showDate) + 2
      return <section className="td-sec" key={section.key} aria-labelledby={`${prefix}-${section.key}`}>
        <div className="td-section-band">
          <h3 id={`${prefix}-${section.key}`}><span className="td-section-number">{index + 1}</span>{section.label}</h3>
          <span className="td-section-count">{sums ? `${sums.pending} pending · ${sums.completed} completed` : ''}</span>
        </div>
        {lines.length === 0 ? <p className="td-none">{show === 'all' ? 'No entries in this period.' : `No ${show} entries in this period.`}</p> : <div className="td-table-wrap" tabIndex={0} role="region" aria-labelledby={`${prefix}-${section.key}`}>
          <table className="td-table td-report-table" style={{ '--td-report-min': `${reportColumns * 140}px` } as CSSProperties}>
            <colgroup>
              <SerialCol />{showPerson && <col className="td-rc-person" />}{showDate && <col className="td-rc-date" />}
              {mine.map(column => <col key={column.id} className="td-rc-data" />)}{earlier && <col className="td-rc-data" />}<col className="td-rc-status" />
            </colgroup>
            <thead><tr>
              <SerialHead />{showPerson && <th scope="col">Employee</th>}{showDate && <th scope="col">Date</th>}
              {mine.map(column => <th scope="col" key={column.id}>{column.name}</th>)}{earlier && <th scope="col">Earlier entry</th>}
              <th scope="col">Status</th>
            </tr></thead>
            <tbody>{lines.map((line, index) => <LineRow key={line.id} line={line} n={index + 1} columns={mine} timeZone={timeZone} showPerson={showPerson} showDate={showDate} earlier={earlier} />)}</tbody>
          </table>
        </div>}
      </section>
    })}
  </div>
}
