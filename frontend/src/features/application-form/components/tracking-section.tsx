import { CheckSquare, ChevronRight, Square, XSquare } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { SerialCell, SerialHead } from '@/shared/ui/table-serial'
import { TRACKING_STATUS_LABELS, formatFormDate, isOpenableRow } from '../form-model'
import type { TrackingRow } from '../types'
import { Section } from './sections'

/** Done and not-started rows say it with their box alone; only the states that need attention get a word. */
const QUIET_STATUS: ReadonlySet<TrackingRow['status']> = new Set(['completed', 'not_started'])

function StatusMark({ status }: { status: TrackingRow['status'] }) {
  if (status === 'completed') return <CheckSquare className="af-box is-done" aria-hidden="true" />
  if (status === 'not_applicable') return <Square className="af-box is-na" aria-hidden="true" />
  if (status === 'failed') return <XSquare className="af-box is-failed" aria-hidden="true" />
  return <Square className={cn('af-box', status === 'in_progress' && 'is-now')} aria-hidden="true" />
}

/** Section 7: one row per recruitment stage, live. Opening a row opens the stage's own form for people allowed to work it. */
export function TrackingSection({
  rows,
  hasOrder,
  canOpen,
  onOpen,
  closure,
}: {
  rows: TrackingRow[]
  hasOrder: boolean
  canOpen: boolean
  onOpen: (row: TrackingRow) => void
  closure?: string
}) {
  const stages = rows.filter(row => row.stage > 0 || (row.key === 'invoice_generated' && row.status === 'completed'))
  return (
    <Section no={7} aside={closure || undefined}>
      {!hasOrder || stages.length === 0 ? (
        <div className="af-rowtable">
          <div className="af-track-empty">
            {hasOrder ? 'No stage information yet.' : 'This candidate is not matched to a job yet, so there are no stages to track. Choose a job at the top of the page to start the process.'}
          </div>
        </div>
      ) : (
        <div className="af-table-scroll" role="region" aria-label="Recruitment process tracking" tabIndex={0}>
          <table className="af-track" aria-label="Recruitment process tracking">
            <thead className="af-track-head"><tr>
              <SerialHead /><th scope="col" className="af-stage-heading">Stage</th><th scope="col">Result</th><th scope="col">Date</th>
            </tr></thead>
            <tbody>
              {stages.map((row, index) => {
                const openable = canOpen && isOpenableRow(row)
                const title = row.stage === 1 && row.status === 'completed' ? 'Prescreened' : row.systemLabel || row.label
                const outcome = row.outcome && !['completed manually', 'completed'].includes(row.outcome.toLowerCase()) ? row.outcome : ''
                const result = outcome || (QUIET_STATUS.has(row.status) ? '' : TRACKING_STATUS_LABELS[row.status])
                const name = <><StatusMark status={row.status} /><b>{title}</b></>
                return <tr key={row.key} className={cn('af-track-row', `is-${row.status}`, row.current && 'is-current', openable && 'is-openable')}>
                  <SerialCell n={index + 1} />
                  <th scope="row">
                    {openable
                      ? <button type="button" className="af-track-name" onClick={() => onOpen(row)} aria-label={`Open stage ${row.stage}: ${row.label}`}>{name}</button>
                      : <span className="af-track-name">{name}</span>}
                  </th>
                  <td>{result && <span className={cn('af-status', `is-${row.status}`)}>{result}</span>}</td>
                  <td className="af-track-date">{row.date ? formatFormDate(row.date) : ''}{openable && <ChevronRight className="af-track-go" aria-hidden="true" />}</td>
                </tr>
              })}
            </tbody>
          </table>
        </div>
      )}
    </Section>
  )
}
