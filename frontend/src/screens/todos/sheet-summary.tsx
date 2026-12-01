import { ChevronDown } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import type { ReportPerson } from './sheet-api'
import { SECTIONS, stampTime, tally, type DraftRow, type SectionKey } from './sheet-model'

const Bar = ({ value }: { value: number }) => <span className="td-bar" role="img" aria-label={`${value}% completed`}><i style={{ width: `${value}%` }} /></span>

/** What is on the open sheet: one button per section that jumps to it (pending against done; amber when something is carried over), and the day's total. */
export function SheetSummary({ rows, onGo }: { rows: DraftRow[]; onGo: (section: SectionKey) => void }) {
  const total = tally(rows)
  return <section className="td-kpis" aria-label="Summary of this sheet">
    {SECTIONS.map((section, index) => {
      const sums = tally(rows.filter(row => row.section === section.key))
      const warn = sums.overdue > 0
      return <button type="button" key={section.key} className={cn('td-kpi', warn && 'is-warn', sums.total === 0 && 'is-empty')} onClick={() => onGo(section.key)}
        aria-label={`${section.label}: ${sums.pending} pending, ${sums.completed} done${sums.carried ? `, ${sums.carried} carried over` : ''}. Go to section`}>
        <span className="td-kpi-name"><b>{index + 1}</b>{section.label}</span>
        <strong>{sums.total === 0 ? '–' : sums.pending}<small>{sums.total === 0 ? '' : ' pending'}</small></strong>
        <span className="td-kpi-sub">
          {sums.total === 0 ? 'Nothing yet' : `${sums.completed} done`}
          {sums.carried > 0 && <em> · {sums.carried} carried over</em>}
        </span>
      </button>
    })}
    <div className="td-kpi is-total" role="group" aria-label="All sections">
      <span className="td-kpi-name">All sections</span>
      <strong>{total.rate}%<small> completed</small></strong>
      <span className="td-kpi-sub">{total.completed} of {total.total} done{total.overdue > 0 && <em> · {total.overdue} overdue</em>}</span>
      <Bar value={total.rate} />
    </div>
  </section>
}

/** Management: one chip per team member with their pending count; the open sheet's owner is highlighted, a click opens another person's sheet. */
export function EmployeeChips({ people, selected, onPick }: { people: ReportPerson[]; selected: string; onPick: (id: string) => void }) {
  return <nav className="td-chips" aria-label="Team members">
    {people.map(person => {
      const empty = person.total === 0
      return <button type="button" key={person.id} aria-current={person.id === selected ? 'true' : undefined} onClick={() => onPick(person.id)}
        className={cn('td-chip', person.id === selected && 'is-on', empty && 'is-empty', person.overdue > 0 && 'is-warn')}
        title={empty ? `${person.name}: no entries yet` : `${person.name}: ${person.pending} pending, ${person.completed} done${person.overdue ? `, ${person.overdue} overdue` : ''}`}>
        <span className="td-chip-name">{person.name}</span>
        <span className="td-chip-count">{empty ? 'No entries' : `${person.pending} pending`}</span>
      </button>
    })}
  </nav>
}

/** Management: every person's day in a compact table. Choosing a name opens that person's sheet. */
export function TeamOverview({ people, selected, onPick, loading, timeZone }: {
  people: ReportPerson[]; selected: string; onPick: (id: string) => void; loading: boolean; timeZone: string
}) {
  const pending = people.reduce((sum, person) => sum + person.pending, 0)
  const completed = people.reduce((sum, person) => sum + person.completed, 0)
  const overdue = people.reduce((sum, person) => sum + person.overdue, 0)
  return <details className="td-team">
    <summary>
      <span className="td-team-title">Team for this day</span>
      <small>{loading ? 'Updating…' : `${people.length} ${people.length === 1 ? 'person' : 'people'} · ${pending} pending · ${completed} done${overdue ? ` · ${overdue} overdue` : ''}`}</small>
      <ChevronDown size={18} aria-hidden="true" className="td-team-chevron" />
    </summary>
    <div className="td-team-scroll">
      <table className="td-team-table">
        <thead><tr>
          <th scope="col">Employee</th><th scope="col" className="is-num">Pending</th><th scope="col" className="is-num">Completed</th>
          <th scope="col" className="is-num">Carried over</th><th scope="col">Last update</th>
        </tr></thead>
        <tbody>
          {people.map(person => <tr key={person.id} className={cn(person.id === selected && 'is-selected')}>
            <th scope="row" data-label="Employee">
              <button type="button" className="td-team-open" aria-current={person.id === selected ? 'true' : undefined} onClick={() => onPick(person.id)}>{person.name}</button>
            </th>
            <td className="is-num" data-label="Pending">{person.pending}</td>
            <td className="is-num" data-label="Completed">{person.completed}</td>
            <td className={cn('is-num', person.carried > 0 && 'is-late')} data-label="Carried over">{person.carried}</td>
            <td className="td-team-last" data-label="Last update">{person.lastUpdate ? stampTime(person.lastUpdate, timeZone) : <span className="td-noentries">No entries yet</span>}</td>
          </tr>)}
        </tbody>
      </table>
    </div>
  </details>
}
