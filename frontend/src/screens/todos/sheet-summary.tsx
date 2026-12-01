import { cn } from '@/shared/lib/cn'
import type { ReportPerson } from './sheet-api'
import { SECTIONS, countText, tally, type DraftRow, type Tally } from './sheet-model'

const Bar = ({ value }: { value: number }) => <span className="td-bar" role="img" aria-label={`${value}% completed`}><i style={{ width: `${value}%` }} /></span>

/** What is on the open sheet: one tile per section (pending against completed) and the sheet's totals. */
export function SheetSummary({ rows }: { rows: DraftRow[] }) {
  const total = tally(rows)
  return <section className="td-kpis" aria-label="Summary of this sheet">
    {SECTIONS.map((section, index) => {
      const sums = tally(rows.filter(row => row.section === section.key))
      return <div key={section.key} className={cn('td-kpi', sums.pending > 0 && 'has-pending')}>
        <span className="td-kpi-name"><b>{index + 1}</b>{section.label}</span>
        <strong>{sums.total}</strong>
        <span className="td-kpi-sub">{countText(sums)}</span>
        <Bar value={sums.rate} />
      </div>
    })}
    <div className="td-kpi is-total">
      <span className="td-kpi-name">All sections</span>
      <strong>{total.rate}%</strong>
      <span className="td-kpi-sub">{total.completed} of {total.total} completed</span>
      <span className="td-kpi-flags">
        {total.carried > 0 && <em>{total.carried} carried over</em>}
        {total.overdue > 0 && <em className="is-late">{total.overdue} overdue</em>}
        {total.carried === 0 && total.overdue === 0 && <em>Nothing carried over</em>}
      </span>
    </div>
  </section>
}

/** Management: every person's day at a glance. Choosing a name opens that person's sheet. */
export function TeamOverview({ people, selected, onPick, loading }: { people: ReportPerson[]; selected: string; onPick: (id: string) => void; loading: boolean }) {
  const pending = people.reduce((sum, person) => sum + person.pending, 0)
  const completed = people.reduce((sum, person) => sum + person.completed, 0)
  const overdue = people.reduce((sum, person) => sum + person.overdue, 0)
  return <details className="td-team">
    <summary><span>Team for this day</span>
      <small>{loading ? 'Updating…' : `${people.length} ${people.length === 1 ? 'person' : 'people'} · ${pending} pending · ${completed} completed${overdue ? ` · ${overdue} overdue` : ''}`}</small></summary>
    <div className="td-team-scroll">
      <table className="td-team-table">
        <thead><tr>
          <th scope="col">Employee</th><th scope="col" className="is-num">Pending</th><th scope="col" className="is-num">Completed</th>
          <th scope="col" className="is-num">Carried over</th><th scope="col" className="is-num">Overdue</th><th scope="col">Done</th><th scope="col"><span className="td-sr">Open</span></th>
        </tr></thead>
        <tbody>
          {people.map((person: Tally & { id: string; name: string }) => <tr key={person.id} className={cn(person.id === selected && 'is-selected')}>
            <th scope="row" data-label="Employee">{person.name}</th>
            <td className="is-num" data-label="Pending">{person.pending}</td>
            <td className="is-num" data-label="Completed">{person.completed}</td>
            <td className="is-num" data-label="Carried over">{person.carried}</td>
            <td className={cn('is-num', person.overdue > 0 && 'is-late')} data-label="Overdue">{person.overdue}</td>
            <td data-label="Done"><span className="td-team-rate"><Bar value={person.rate} /><b>{person.total ? `${person.rate}%` : '—'}</b></span></td>
            <td className="td-team-open"><button type="button" aria-pressed={person.id === selected} onClick={() => onPick(person.id)}>{person.id === selected ? 'Viewing' : 'Open sheet'}</button></td>
          </tr>)}
        </tbody>
      </table>
    </div>
  </details>
}
