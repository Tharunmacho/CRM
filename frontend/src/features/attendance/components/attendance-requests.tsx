import type { ReactNode } from 'react'
import { useState } from 'react'
import { Check, CircleDashed, X } from 'lucide-react'
import { EmptyState, Panel } from '@/shared/ui/display'
import { Button } from '@/shared/ui/primitives'
import { Tabs } from '@/shared/ui/overlay'
import { DataTable, type Column } from '@/shared/ui/table'
import { ExcelButton } from '@/shared/ui/excel-button'
import { dataTableExcel } from '@/shared/ui/table-excel'
import { excelFileName, excelLines } from '@/shared/lib/excel-table'
import { RecordIdentity } from '@/shared/ui/workspace'
import { approvalLabel, readableStatus, requestLabels, type AttendanceRequest } from '../policy-model'
import { dayLabel, stamp } from '../format'
import { CardHead, RequestStatus } from './attendance-status'

export type DecisionAction = 'approve' | 'reject' | 'accept_cover' | 'decline_cover' | 'nominate'
type Filter = 'all' | 'mine' | 'pending' | 'approved' | 'rejected'
type Decide = (request: AttendanceRequest, action: DecisionAction) => void

function matches(request: AttendanceRequest, filter: Filter) {
  if (filter === 'mine') return request.canDecide || request.canRespondCover || request.canNominateCover
  if (filter === 'pending') return request.status === 'pending' || request.status === 'awaiting_cover'
  if (filter === 'approved' || filter === 'rejected') return request.status === filter
  return true
}

const CONVERTED_NOTE = 'Recorded as unpaid leave because the monthly paid-leave allowance is already used.'

/** What a request says besides its reason: an emergency permission, the cover's answer, when the cover ran. */
function requestNotes(request: AttendanceRequest, timezone: string) {
  return [
    request.emergencyOverride && 'An admin allowed one extra permission. Your free minutes for the month still apply.',
    request.coverNote && `Cover response: ${request.coverNote}`,
    request.status === 'approved' && request.coverStatus === 'accepted' && !request.coverStartedAt && 'The cover person takes over on the leave date.',
    request.coverStartedAt && `Cover started ${stamp(request.coverStartedAt, timezone)}${request.coverSettledAt ? ` and ended ${stamp(request.coverSettledAt, timezone)}` : ' and is still going'}.`,
  ].filter(Boolean) as string[]
}

/** The day a request is for, and its minutes when it has any: "4 Dec · 30 min". */
const requestWhen = (request: AttendanceRequest) => `${dayLabel(request.date)}${request.minutes > 0 ? ` · ${request.minutes} min` : ''}`

/** One approval stage in words: who decided and when, or that it is still waiting. */
function stageText(request: AttendanceRequest, stage: string, timezone: string) {
  const result = request.approvals[stage]
  return result ? `${result.approved ? 'Approved' : 'Rejected'} by ${result.name} · ${stamp(result.at, timezone)}` : 'Waiting for a decision'
}

const canAct = (request: AttendanceRequest) => request.canNominateCover || request.canRespondCover || request.canDecide

/** The approval stages under a request's status, one line each, with the decider's reason when one was given. */
function ApprovalTrack({ request, timezone }: { request: AttendanceRequest; timezone: string }) {
  return <ol className="att-track" aria-label="Approval stages">
    {request.requiredStages.map((stage) => {
      const result = request.approvals[stage]
      const state = result ? (result.approved ? 'approved' : 'rejected') : 'waiting'
      return <li key={stage} data-state={state}>
        <strong>{state === 'approved' ? <Check size={13} aria-hidden="true" /> : state === 'rejected' ? <X size={13} aria-hidden="true" /> : <CircleDashed size={13} aria-hidden="true" />}{approvalLabel(stage)}</strong>
        <span>{stageText(request, stage, timezone)}</span>
        {result?.reason && <p>{result.reason}</p>}
      </li>
    })}
  </ol>
}

/**
 * The columns of a requests table; the Excel download reads the same list. The Actions column is there only while a request of the list
 * waits on the person looking (a decision, a cover answer or a cover to choose); its share then comes out of the others.
 */
function requestColumns({ timezone, disabled, withActions, onDecision }: { timezone: string; disabled: boolean; withActions: boolean; onDecision: Decide }): Column<AttendanceRequest>[] {
  const [employee, kind, reason, cover, status] = withActions ? [16, 13, 22, 12, 19] : [19, 16, 28, 15, 22]
  const actions: Column<AttendanceRequest>[] = withActions ? [{
    key: 'actions', header: 'Actions', width: '18%', actions: true,
    render: (request) => canAct(request) ? <div className="att-req-actions">
      {request.canNominateCover && <Button size="sm" disabled={disabled} onClick={() => onDecision(request, 'nominate')}>Choose a cover colleague</Button>}
      {request.canRespondCover && <><Button size="sm" disabled={disabled} onClick={() => onDecision(request, 'decline_cover')}>Decline cover</Button><Button size="sm" variant="primary" disabled={disabled} onClick={() => onDecision(request, 'accept_cover')}>Accept cover</Button></>}
      {request.canDecide && <><Button size="sm" variant="dangerGhost" disabled={disabled} onClick={() => onDecision(request, 'reject')}>Reject</Button><Button size="sm" variant="primary" disabled={disabled} onClick={() => onDecision(request, 'approve')}>Approve</Button></>}
    </div> : null,
  }] : []
  return [
    {
      key: 'name', header: 'Employee', width: `${employee}%`,
      exportValue: (request) => excelLines(request.name, `Requested ${stamp(request.createdAt, timezone)}`),
      render: (request) => <RecordIdentity name={request.name} detail={`Requested ${stamp(request.createdAt, timezone)}`} />,
    },
    {
      key: 'request', header: 'Request', width: `${kind}%`,
      exportValue: (request) => excelLines(requestLabels[request.kind], requestWhen(request)),
      render: (request) => <div className="att-two"><strong>{requestLabels[request.kind]}</strong><small>{requestWhen(request)}</small></div>,
    },
    {
      key: 'reason', header: 'Reason', width: `${reason}%`, align: 'text',
      exportValue: (request) => excelLines(request.reason, request.convertedFromPaidLeave && CONVERTED_NOTE, ...requestNotes(request, timezone)),
      render: (request) => <div className="att-req-reason">
        <p>{request.reason}</p>
        {request.convertedFromPaidLeave && <p className="att-req-warn">{CONVERTED_NOTE}</p>}
        {requestNotes(request, timezone).map((note) => <p key={note} className="att-help">{note}</p>)}
      </div>,
    },
    {
      key: 'cover', header: 'Cover', width: `${cover}%`,
      exportValue: (request) => request.coverName ? excelLines(request.coverName, readableStatus(request.coverStatus ?? 'requested')) : '',
      render: (request) => request.coverName
        ? <div className="att-two"><strong>{request.coverName}</strong><small>{readableStatus(request.coverStatus ?? 'requested')}</small></div>
        : <span className="att-muted" aria-label="No cover">–</span>,
    },
    {
      key: 'status', header: 'Status', width: `${status}%`,
      exportValue: (request) => excelLines(readableStatus(request.status), ...request.requiredStages.map((stage) => {
        const reasonGiven = request.approvals[stage]?.reason
        return `${approvalLabel(stage)}: ${stageText(request, stage, timezone)}${reasonGiven ? ` (${reasonGiven})` : ''}`
      })),
      render: (request) => <div className="att-req-status"><RequestStatus status={request.status} /><ApprovalTrack request={request} timezone={timezone} /></div>,
    },
    ...actions,
  ]
}

/** One list of requests: its heading with the Excel download, an optional filter, then the table (or why it is empty). */
function RequestSection({ label, title, meta, action, filter, rows, all, empty, fileName, timezone, disabled, onDecision }: {
  label: string
  title: string
  meta: string
  action?: ReactNode
  filter?: ReactNode
  /** The requests listed (the filter applied). */
  rows: AttendanceRequest[]
  /** Every request of the list, whatever the filter, so the Actions column does not come and go with the filter. */
  all: AttendanceRequest[]
  empty: ReactNode
  fileName: string
  timezone: string
  disabled: boolean
  onDecision: Decide
}) {
  const columns = requestColumns({ timezone, disabled, withActions: all.some(canAct), onDecision })
  return <section className="att-section" aria-label={label}>
    <CardHead title={title} meta={meta} action={<>{action}<ExcelButton disabled={!rows.length} table={() => dataTableExcel(excelFileName(fileName), columns, rows)} /></>} />
    {filter}
    <Panel flush className="att-card att-req-table">
      {!rows.length ? empty : <DataTable compact stackBelow={1280} rows={rows} columns={columns} rowKey={(request) => request.id} pageSize={50} />}
    </Panel>
  </section>
}

/** Requests as tables (the cover requests waiting on you first), with a status filter on the main list (no counts on the filter). */
export function RequestsView({ requests, own, timezone, disabled, incomingCover, heading, headingMeta, clearAction, onDecision }: {
  requests: AttendanceRequest[]
  own: boolean
  timezone: string
  disabled: boolean
  incomingCover: AttendanceRequest[]
  heading: string
  headingMeta: string
  clearAction?: ReactNode
  onDecision: Decide
}) {
  const [filter, setFilter] = useState<Filter>('all')
  const tabs: { key: Filter; label: string }[] = [
    { key: 'all', label: 'All' },
    ...(own ? [] : [{ key: 'mine' as const, label: 'Needs my decision' }]),
    { key: 'pending', label: 'Pending' },
    { key: 'approved', label: 'Approved' },
    { key: 'rejected', label: 'Rejected' },
  ]
  const active = tabs.some((tab) => tab.key === filter) ? filter : 'all'
  const visible = requests.filter((request) => matches(request, active))
  return <div className="att-stack">
    {incomingCover.length > 0 && <RequestSection label="Cover requests for you" title="Colleagues asking you to cover" meta="If you accept, you agree to do your colleague's work while they are away."
      rows={incomingCover} all={incomingCover} empty={null} fileName="Cover requests" timezone={timezone} disabled={disabled} onDecision={onDecision} />}
    <RequestSection label={heading} title={heading} meta={headingMeta} action={clearAction} rows={visible} all={requests} fileName="Attendance requests" timezone={timezone} disabled={disabled} onDecision={onDecision}
      filter={<div className="att-filter-row"><Tabs variant="pill" tabs={tabs} active={active} onChange={(key) => setFilter(key as Filter)} /></div>}
      empty={<EmptyState title="No requests in this view" description={requests.length ? 'Choose another status to see the rest.' : own ? 'Your permission, leave and overtime requests appear here after submission.' : 'Employee requests and their approval history will appear here.'} />} />
  </div>
}
