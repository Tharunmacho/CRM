import { CheckCircle2, UserX } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { TOTAL_STAGES } from '@/shared/workflow/stages'
import { initials } from '@/shared/lib/format'
import { SummaryCards } from '@/shared/ui/workspace'
import { ScrollEdges } from '@/screens/tasks/daily-table'
import { SERIAL_WIDTH, SerialCell, SerialCol, SerialHead } from '@/shared/ui/table-serial'
import { hueOf } from './report-table'
import { OrganizerWorkPanel } from './report-organizer'
import { LongestWaitingPanel } from './report-lists'
import { taskSummary } from './report-management'
import { buildStageMatrix, buildWorkDoneMatrix, numberText, periodTitle, reportPeople, shownOverdue, type MatrixRow, type WorkDoneRow } from './daily-report-view'
import type { ViewProps } from './report-views'

/** A figure: a button when there is a list behind it, plain when not, a dash for zero or not counted. */
function Figure({ value, label, onOpen }: { value: number | null | undefined; label: string; onOpen?: () => void }) {
  if (value == null || (value <= 0 && !onOpen)) return <span className="dw-none" aria-label={value === 0 ? '0' : 'not counted'}>{'–'}</span>
  return onOpen
    ? <button type="button" className={"dwr-link"} onClick={onOpen} aria-label={`${numberText(value)} ${label}. Show the list`}>{numberText(value)}</button>
    : <span className={"dwr-plain"}>{numberText(value)}</span>
}

/**
 * The matrix fits its panel: fixed layout, the Recruiter column as wide as the names need, the 14 figure columns (No job, stages 1 to 13) share the rest
 * equally, The Total column is a little wider. Under MATRIX_MIN the table stops shrinking and the scroll box (ScrollEdges) takes over.
 */
const NAME_WIDTH = 150
const TOTAL_WIDTH = 56
const MATRIX_MIN = SERIAL_WIDTH + NAME_WIDTH + TOTAL_WIDTH + 14 * 44
const WORK_LABEL_WIDTH = 68
const WORK_MIN = SERIAL_WIDTH + NAME_WIDTH + TOTAL_WIDTH + WORK_LABEL_WIDTH + 12 * 44

function Person({ name }: { name: string }) {
  return <span className="dwr-person"><span className={cn('record-avatar', `avatar-hue-${hueOf(name)}`)} aria-hidden="true">{initials(name)}</span><span className="dwr-who">{name}</span></span>
}

export function TaskReportCards({ report }: Pick<ViewProps, 'report'>) {
  const summary = taskSummary(report)
  const cards = summary ? [
    { label: 'Stages completed', value: numberText(summary.completed), icon: CheckCircle2, tone: 'green' as const },
    { label: 'Stopped or lost', value: numberText(summary.stopped), icon: UserX, tone: 'amber' as const },
  ] : []
  return cards.length ? <div className="rp-cards" data-count={cards.length}><SummaryCards items={cards} /></div> : null
}

/**
 * The Task report, read as a manager: two cards at the top (stages completed, stopped or lost in the period), the 13 stages recruiter by recruiter with totals, stage by stage with its waits and who has waited longest.
 * Waiting is what is true now; completed and lost follow the period; the recruiter filter narrows all of it to one person.
 */
export function TaskReportView({ report, roster, staff, today, timeZone, clientFilter, onDrill }: ViewProps) {
  const team = report.scope === 'team'
  const picked = team ? staff : ''
  const matrix = buildStageMatrix(report, picked)
  const work = buildWorkDoneMatrix(report, picked, roster)
  const periodText = periodTitle(report.period, today)
  const insight = report.taskInsight
  const people = reportPeople(roster.length ? roster : report.staff)
  const overdue = shownOverdue(report)
  const line = insight?.stuckDays ?? 7
  const drill = (no: number, id: string | null) => (id !== 'other' && (no > 0 || (matrix.total[String(no)] ?? 0) > 0) ? () => onDrill(`stage:${no}`, id) : undefined)
  const one = picked ? people.find(row => row.id === picked)?.name : undefined
  /** A figure of the Work done table: a list of exactly those stage records behind it. */
  const doneDrill = (which: string, id: string | null, value: number | null | undefined) => {
    if (value == null) return undefined
    return value > 0 ? () => onDrill(`taskDone:${which}`, id) : undefined
  }

  const workRow = (item: WorkDoneRow, index: number) => <tr key={item.id} className="dwm-row">
    <SerialCell n={index + 1} />
    <th scope="row" className="dwr-name"><Person name={item.name} /></th>
    {work!.stages.map(stage => <td key={stage.no} className="is-num"><Figure value={item.cells[stage.no] ?? 0} label={`completed at ${stage.name}`} onOpen={doneDrill(String(stage.no), item.id, item.cells[stage.no] ?? 0)} /></td>)}
    <td className="is-num is-strong"><Figure value={item.total} label="stages completed in total" onOpen={doneDrill('all', item.id, item.total)} /></td>
  </tr>

  const row = (item: MatrixRow, index: number) => <tr key={item.id} className="dwm-row">
    <SerialCell n={index + 1} />
    <th scope="row" className="dwr-name"><Person name={item.name} /></th>
    <td className="is-num"><Figure value={item.cells['0']} label="with no job" onOpen={drill(0, item.id)} /></td>
    {matrix.stages.map(stage => <td key={stage.no} className="is-num"><Figure value={item.cells[String(stage.no)]} label={stage.name} onOpen={drill(stage.no, item.id)} /></td>)}
    <td className="is-num is-strong"><Figure value={item.cells.total} label="in total" /></td>
  </tr>

  const flowTitle = one ? `${one}: stage by stage` : 'Stage by stage'
  const statuses = ['Completed', 'Pending', 'Declined', 'Rejected', 'All'] as const
  const stageRows = matrix.stages.map(stage => {
    const counts = insight?.taskStageCounts?.[String(stage.no)]
    const name = stage.no === TOTAL_STAGES ? 'Departure' : stage.name
    return { stage, name, figures: statuses.map(status => counts ? status === 'All'
      ? Object.values(counts).reduce((total, count) => total + count, 0)
      : counts[status] ?? 0 : null) }
  })

  return <>

    {work && <section className="dw-panel dwm-panel rp-panel" aria-label="Work done, recruiter by recruiter">
      <div className="dw-panel-head">
        <div><h2>{one ? `${one}: work done` : 'Work done'}<span className="rp-sub"> ({periodText})</span></h2></div>
      </div>
      {work.rows.length === 0
        ? <p className="dwb-none">Nobody in this selection.</p>
        : <ScrollEdges label="Work done in the chosen period, by recruiter and stage. Scroll sideways for more stages">
          <table className="dwr-table dwm-table is-matrix is-done" style={{ minWidth: WORK_MIN }}>
            <caption className="rp-sr">Stage records completed for candidates on the current Tasks All list in the period ({periodText}), by recruiter and stage</caption>
            <colgroup><SerialCol /><col style={{ width: NAME_WIDTH }} /><col style={{ width: WORK_LABEL_WIDTH }} />{work.stages.slice(1).map(stage => <col key={stage.no} />)}<col style={{ width: TOTAL_WIDTH }} /></colgroup>
            <thead><tr>
              <SerialHead />
              <th scope="col" className="dwr-name-head">Recruiter</th>
              {work.stages.map(stage => <th key={stage.no} scope="col" className="is-num" title={`Stage ${stage.no}: ${stage.name} (completed records, including declined and rejected outcomes)`}><span className="dwm-h-no">{stage.no}</span><span className="dwm-h-name">{stage.no === 1 ? 'Prescreened' : stage.no === 2 ? 'Forwarding' : stage.short}</span></th>)}
              <th scope="col" className="is-num" title="Stage records completed in the period"><span className="dwm-h-no">&Sigma;</span><span className="dwm-h-name">Total</span></th>
            </tr></thead>
            <tbody>{work.rows.map(workRow)}</tbody>
            <tfoot><tr className="dwr-total dwm-row">
              <SerialCell />
              <th scope="row" className="dwr-name">Total</th>
              {work.stages.map(stage => <td key={stage.no} className="is-num"><Figure value={work.total.cells[stage.no] ?? 0} label={`completed at ${stage.name}`} onOpen={doneDrill(String(stage.no), null, work.total.cells[stage.no] ?? 0)} /></td>)}
              <td className="is-num is-strong"><Figure value={work.total.total} label="stages completed in total" onOpen={doneDrill('all', null, work.total.total)} /></td>
            </tr></tfoot>
          </table>
        </ScrollEdges>}
    </section>}

    <section className="dw-panel dwm-panel rp-panel" aria-label="Waiting now, recruiter by recruiter">
      <div className="dw-panel-head">
        <div><h2>{one ? `${one}: waiting now` : 'Waiting now'}</h2></div>
        {(!clientFilter || clientFilter === 'all') && overdue != null && overdue > 0 && <button type="button" className="rp-link" onClick={() => onDrill('tasksOverdue', null)}>{numberText(overdue)} overdue {overdue === 1 ? 'task' : 'tasks'}</button>}
      </div>
      {matrix.rows.length === 0
        ? <p className="dwb-none">Nobody in this selection.</p>
        : <ScrollEdges label="Candidates waiting now at each stage, by recruiter. Scroll sideways for more stages">
          <table className="dwr-table dwm-table is-matrix" style={{ minWidth: MATRIX_MIN }}>
            <caption className="rp-sr">Candidates waiting at each stage now, by recruiter</caption>
            <colgroup><SerialCol /><col style={{ width: NAME_WIDTH }} />{Array.from({ length: 14 }, (_, i) => <col key={i} />)}<col style={{ width: TOTAL_WIDTH }} /></colgroup>
            <thead><tr>
              <SerialHead />
              <th scope="col" className="dwr-name-head">Recruiter</th>
              <th scope="col" className="is-num" title="No job yet: candidates who are on the recruiter's list but not yet matched to a job (order) of a client."><span className="dwm-h-no">{'–'}</span><span className="dwm-h-name">No job</span></th>
              {matrix.stages.map(stage => <th key={stage.no} scope="col" className="is-num" title={`Stage ${stage.no}: ${stage.name}`}><span className="dwm-h-no">{stage.no}</span><span className="dwm-h-name">{stage.short}</span></th>)}
              <th scope="col" className="is-num"><span className="dwm-h-no">&Sigma;</span><span className="dwm-h-name">Total</span></th>
            </tr></thead>
            <tbody>{matrix.rows.map(row)}</tbody>
            <tfoot><tr className="dwr-total dwm-row">
              <SerialCell />
              <th scope="row" className="dwr-name">Total</th>
              <td className="is-num"><Figure value={matrix.total['0']} label="with no job" onOpen={drill(0, null)} /></td>
              {matrix.stages.map(stage => <td key={stage.no} className="is-num"><Figure value={matrix.total[String(stage.no)]} label={stage.name} onOpen={drill(stage.no, null)} /></td>)}
              <td className="is-num is-strong"><Figure value={matrix.total.total} label="in total" /></td>
            </tr></tfoot>
          </table>
        </ScrollEdges>}
    </section>

    <section className="dw-panel dwm-panel rp-panel" aria-label={flowTitle}>
      <div className="dw-panel-head"><div><h2>{flowTitle}</h2></div></div>
      <ScrollEdges label="Stage by stage">
        <table className="dwr-table dwm-table is-flow is-stages" style={{ minWidth: 740 + SERIAL_WIDTH }}>
          <caption className="rp-sr">Stage by stage. Each stage after Prescreening follows candidates who completed the previous stage.</caption>
          <colgroup><SerialCol /><col />{statuses.map(status => <col key={status} style={{ width: 110 }} />)}</colgroup>
          <thead><tr>
            <SerialHead />
            <th scope="col" className="dwr-name-head">Stage</th>
            {statuses.map(status => <th key={status} scope="col" className="is-num">{status}</th>)}
          </tr></thead>
          <tbody>{stageRows.map(({ stage, name, figures }, index) => <tr key={stage.no} className="dwm-row">
            <SerialCell n={index + 1} />
            <th scope="row" className="dwr-name"><span className="dwr-who">{name}</span></th>
            {statuses.map((status, i) => {
              const metric = `taskStageStatus:${stage.no}${status === 'All' ? '' : `:${status}`}`
              return <td key={status} className="is-num"><Figure value={figures[i]} label={`${status} at ${name}`}
                onOpen={figures[i] == null ? undefined : () => onDrill(metric, picked || null)} /></td>
            })}
          </tr>)}</tbody>
        </table>
      </ScrollEdges>
    </section>

    <OrganizerWorkPanel period={report.period} staff={picked} timeZone={timeZone} clientFilter={clientFilter} />

    {insight && <LongestWaitingPanel rows={insight.longest} line={line} />}
  </>
}
