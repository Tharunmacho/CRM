import { useMemo, type ReactNode } from 'react'
import { CircleAlert, CircleCheck, Clock, Minus, Users, X, type LucideIcon } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { initials } from '@/shared/lib/format'
import { Panel } from '@/shared/ui/display'
import { DataTable, type Column } from '@/shared/ui/table'
import {
  NO_WORK, STATUS_LABEL, WORK_LABEL, donePercent, followUpByCount, peopleByWork, recruiterStatus, staffByAttention, workStatus,
  type DailyStaffSummary, type RecruiterStatus, type RecruiterWork, type WorkStatus,
} from '@/features/daily-work/daily-work-model'

const STATUS_ICON: Record<RecruiterStatus, LucideIcon> = { idle: CircleAlert, behind: Clock, 'on-track': CircleCheck, none: Minus }

/** A deterministic avatar colour per name (the same hue classes as every other avatar in the app). */
function hueOf(name: string) {
  return [...name].reduce((total, character) => total + character.charCodeAt(0), 0) % 6
}

function Avatar({ name }: { name: string }) {
  return <span className={cn('record-avatar dwb-avatar', `avatar-hue-${hueOf(name)}`)} aria-hidden="true">{initials(name)}</span>
}

/** The "All recruiters" reset chip plus, while a recruiter is picked, who is showing. */
function BoardHead({ title, hint, selected, onSelect, children, solo }: {
  title: string; hint: string; selected: string; onSelect: (id: string) => void; children?: ReactNode; solo?: boolean
}) {
  return (
    <div className="dw-panel-head dwb-head">
      <div><h2><Users size={16} aria-hidden="true" /> {title}</h2></div>
      <div className="dwb-head-tools">
        {children}
        {!solo && <button type="button" className={cn('tk-chip', selected === 'all' && 'is-active')} aria-pressed={selected === 'all'} onClick={() => onSelect('all')}>All recruiters</button>}
      </div>
    </div>
  )
}

/**
 * Admin and MD: one card per recruiter, the ones who need attention first (Idle, then Behind, then On track, then no
 * candidates; the status rule is `recruiterStatus` in daily-work-model). A card filters the candidate list below to that
 * recruiter (the ?staff= parameter); pressing it again, or "All recruiters", clears the filter. `idleOnly` narrows the cards to
 * recruiters with nothing done yet (the "Nothing done yet" tile sets it).
 */
export function StaffBoard({ staff, selected, onSelect, idleOnly, onClearIdle }: {
  staff: DailyStaffSummary[]; selected: string; onSelect: (id: string) => void; idleOnly: boolean; onClearIdle: () => void
}) {
  const sorted = useMemo(() => staffByAttention(staff), [staff])
  const shown = idleOnly ? sorted.filter((s) => recruiterStatus(s.summary) === 'idle') : sorted
  return (
    <section className="dw-panel dwb-board" id="recruiters" aria-label="Recruiters">
      <BoardHead title="Recruiters" selected={selected} onSelect={onSelect}
        hint="Recruiters who need attention are first. Select one to see only their candidates below.">
        {idleOnly && <button type="button" className="tk-chip is-active dwb-chip-x" onClick={onClearIdle}>Nothing done yet<X size={14} aria-hidden="true" /><span className="sr-only">Show every recruiter</span></button>}
      </BoardHead>
      {shown.length === 0
        ? <p className="dwb-none">{staff.length === 0 ? 'No recruiters yet.' : 'Every recruiter has done something today.'}</p>
        : <ul className="dwb-cards">{shown.map((s) => <li key={s.userId}><StaffCard s={s} active={selected === s.userId} onSelect={() => onSelect(selected === s.userId ? 'all' : s.userId)} /></li>)}</ul>}
    </section>
  )
}

function StaffCard({ s, active, onSelect }: { s: DailyStaffSummary; active: boolean; onSelect: () => void }) {
  const { toWork, doneToday, total } = s.summary
  const status = recruiterStatus(s.summary)
  const Icon = STATUS_ICON[status]
  const percent = donePercent(s.summary)
  return (
    <button type="button" className={cn('dwb-card', `is-${status}`, active && 'is-active')} aria-pressed={active}
      aria-label={`${s.name}: ${STATUS_LABEL[status]}, ${toWork} to work, ${doneToday} done today. ${active ? 'Showing their candidates. Press to show everyone.' : 'Show their candidates.'}`} onClick={onSelect}>
      <span className="dwb-card-top">
        <Avatar name={s.name} />
        <span className="dwb-card-name"><b title={s.name}>{s.name}</b>{!s.active && <small>Inactive</small>}</span>
        <span className={cn('dwb-chip', `is-${status}`)}><Icon size={13} strokeWidth={2} aria-hidden="true" />{STATUS_LABEL[status]}</span>
      </span>
      {total === 0
        ? <span className="dwb-card-empty">Nothing assigned today</span>
        : <>
          <span className="dwb-card-numbers tnum"><span><b>{toWork}</b> to work</span><i aria-hidden="true">·</i><span><b>{doneToday}</b> done</span><em>{percent}%</em></span>
          <span className="dwb-stack" aria-hidden="true">
            {doneToday > 0 && <i className="is-done" style={{ flexGrow: doneToday }} />}
            {toWork > 0 && <i className="is-todo" style={{ flexGrow: toWork }} />}
          </span>
        </>}
    </button>
  )
}

/** Follow-up counterpart: one card per recruiter with how many follow-up candidates they hold (bar = share of the largest list). */
export function FollowUpBoard({ staff, selected, onSelect }: {
  staff: { userId: string; name: string; active: boolean; summary: { total: number } }[]; selected: string; onSelect: (id: string) => void
}) {
  const sorted = useMemo(() => followUpByCount(staff), [staff])
  const largest = Math.max(1, ...sorted.map((s) => s.summary.total))
  return (
    <section className="dw-panel dwb-board" id="recruiters" aria-label="Recruiters">
      <BoardHead title="Recruiters" selected={selected} onSelect={onSelect}
        hint="Who holds the most follow-up candidates is first. Select one to see only their candidates below." />
      {sorted.length === 0
        ? <p className="dwb-none">No recruiters yet.</p>
        : <ul className="dwb-cards">{sorted.map((s) => {
          const active = selected === s.userId
          const n = s.summary.total
          return (
            <li key={s.userId}>
              <button type="button" className={cn('dwb-card', n === 0 && 'is-none', active && 'is-active')} aria-pressed={active}
                aria-label={`${s.name}: ${n} follow-up ${n === 1 ? 'candidate' : 'candidates'}. ${active ? 'Press to show everyone.' : 'Show their candidates.'}`}
                onClick={() => onSelect(active ? 'all' : s.userId)}>
                <span className="dwb-card-top">
                  <Avatar name={s.name} />
                  <span className="dwb-card-name"><b title={s.name}>{s.name}</b>{!s.active && <small>Inactive</small>}</span>
                </span>
                {n === 0
                  ? <span className="dwb-card-empty">No follow-up candidates</span>
                  : <>
                    <span className="dwb-card-numbers tnum"><span><b>{n}</b> {n === 1 ? 'candidate' : 'candidates'}</span></span>
                    <span className="dwb-stack" aria-hidden="true"><i className="is-todo" style={{ flex: '0 0 auto', width: `${Math.max(4, Math.round((n / largest) * 100))}%` }} /></span>
                  </>}
              </button>
            </li>
          )
        })}</ul>}
    </section>
  )
}


const WORK_ICON: Record<WorkStatus, LucideIcon> = { idle: CircleAlert, working: Clock, done: CircleCheck, none: Minus }
const WORK_CLASS: Record<WorkStatus, string> = { idle: 'idle', working: 'behind', done: 'on-track', none: 'none' }

type Person = { userId: string; name: string; active: boolean }

/** How much of what a recruiter holds is done: the share in figures over the done / still-to-do bar. */
function DoneCell({ work }: { work: RecruiterWork }) {
  const touched = work.assigned - work.untouched
  if (work.assigned === 0) return <span className="dwb-quiet" aria-label="Nothing assigned">–</span>
  return <span className="dwb-done">
    <b className="tnum">{donePercent({ toWork: work.untouched, doneToday: touched })}%</b>
    <span className="dwb-stack" aria-hidden="true">
      {touched > 0 && <i className="is-done" style={{ flexGrow: touched }} />}
      {work.untouched > 0 && <i className="is-todo" style={{ flexGrow: work.untouched }} />}
    </span>
  </span>
}

/**
 * Admin and MD: one row per recruiter with what they hold and what they did: candidates assigned, how much of that is done, and
 * how many were called, how many stages moved and how many remarks written, today and overall. Recruiters with nothing done yet come
 * first. Pressing a row filters the list below to that recruiter; pressing it again, or "All recruiters", shows everyone.
 */
export function WorkBoard({ people, work, selected, onSelect, idleOnly, onClearIdle, solo }: {
  people: Person[]; work: Map<string, RecruiterWork>
  selected: string; onSelect: (id: string) => void; idleOnly: boolean; onClearIdle: () => void
  /** A recruiter's own page: one row, titled "My day", with nothing to pick. */
  solo?: boolean
}) {
  const sorted = useMemo(() => peopleByWork(people, work), [people, work])
  const shown = idleOnly ? sorted.filter((p) => workStatus(work.get(p.userId) ?? NO_WORK) === 'idle') : sorted
  const workOf = (person: Person) => work.get(person.userId) ?? NO_WORK
  const picked = (person: Person) => !solo && selected === person.userId
  const columns: Column<Person>[] = [
    {
      key: 'name', header: 'Recruiter', width: '22%',
      render: (person) => <span className="dwb-person">
        <Avatar name={person.name} />
        <span className="dwb-card-name"><b title={person.name}>{person.name}</b>{!person.active && <small>Inactive</small>}</span>
        {picked(person) && <span className="sr-only">Showing their candidates</span>}
      </span>,
    },
    {
      key: 'status', header: 'Status', width: '13%',
      render: (person) => {
        const status = workStatus(workOf(person))
        const Icon = WORK_ICON[status]
        return <span className={cn('dwb-chip', `is-${WORK_CLASS[status]}`)}><Icon size={13} strokeWidth={2} aria-hidden="true" />{WORK_LABEL[status]}</span>
      },
    },
    { key: 'assigned', header: 'Assigned', width: '10%', render: (person) => <b className="dwb-num tnum">{workOf(person).assigned}</b> },
    { key: 'done', header: 'Done', width: '13%', render: (person) => <DoneCell work={workOf(person)} /> },
    {
      key: 'today', header: 'Today', width: '24%',
      render: (person) => {
        const w = workOf(person)
        return <span className={cn('dwb-work tnum', w.assigned === 0 && 'is-quiet')}><span><b>{w.called}</b> called</span><span><b>{w.moved}</b> stage moved</span><span><b>{w.remarks}</b> remarks</span></span>
      },
    },
    {
      key: 'overall', header: 'Overall', width: '18%',
      render: (person) => {
        const w = workOf(person)
        return <span className={cn('dwb-work tnum', w.assigned === 0 && 'is-quiet')}><span><b>{w.calledAll}</b> called</span><span><b>{w.movedAll}</b> stage moved</span></span>
      },
    },
  ]
  return (
    <section className="dw-panel dwb-board" id="recruiters" aria-label="Recruiters">
      <BoardHead title={solo ? 'My day' : 'Recruiters'} selected={selected} onSelect={onSelect} hint="" solo={solo}>
        {idleOnly && <button type="button" className="tk-chip is-active dwb-chip-x" onClick={onClearIdle}>Nothing done yet<X size={14} aria-hidden="true" /><span className="sr-only">Show every recruiter</span></button>}
      </BoardHead>
      {shown.length === 0
        ? <p className="dwb-none">{people.length === 0 ? 'No recruiters yet.' : 'Every recruiter has done something today.'}</p>
        : <Panel flush className="dwb-table">
          <DataTable compact stackBelow={1024} pageSize={50} rows={shown} columns={columns} rowKey={(person) => person.userId}
            rowClassName={(person) => picked(person) ? 'is-active' : undefined}
            onRowClick={solo ? undefined : (person) => onSelect(selected === person.userId ? 'all' : person.userId)} />
        </Panel>}
    </section>
  )
}
