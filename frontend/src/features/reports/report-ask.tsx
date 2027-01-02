import { useMemo, useState, type FormEvent } from 'react'
import { createPortal } from 'react-dom'
import { AlertCircle, MessageSquareText, X } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { Button } from '@/shared/ui/primitives'
import { EmptyState } from '@/shared/ui/display'
import { DataTable, type Column } from '@/shared/ui/table'
import { ExcelButton } from '@/shared/ui/excel-button'
import { dataTableExcel } from '@/shared/ui/table-excel'
import { excelFileName } from '@/shared/lib/excel-table'
import { useReportData } from './report-api'
import { CLIENT_STATUS_COLUMNS, cellText, type ClientStatusResult, type ClientStatusRow } from './client-status-model'
import { NO_CLIENT, SUGGESTIONS, answerRows, clientCount, groupCounts, groupKey, namesOf, suggestionsFor, understand, type AskAnswer, type AskGroup } from './report-ask-model'
import '@/styles/report-ask.css'

const TOPICS = ['applications', 'candidates', 'orders', 'companies', 'designations', 'reference_agencies', 'users', 'tasks', 'remarks'] as const
const NO_ROWS: ClientStatusRow[] = []
const WIDE = new Set<keyof ClientStatusRow>(['name', 'position'])

/**
 * The Reports search bar, in the Reports heading row beside the title: type a question ("passport to be collect", "visa in progress", "Al Noor visa", "all client wise") and the answer
 * opens in `slot` under the heading (a portal, so the bar stays in the heading row), read from the Task report's rows (Current process, and Travelled), with S.No and Excel like every list. A recruiter's
 * answers hold their own candidates, the Admin's and MD's everyone's (the Task report's own rule). See report-ask-model.ts for the words.
 */
export function ReportAsk({ slot }: { slot: HTMLElement | null }) {
  const store = useStore()
  const [text, setText] = useState('')
  const [answer, setAnswer] = useState<AskAnswer | null>(null)
  const [notUnderstood, setNotUnderstood] = useState('')
  const [open, setOpen] = useState(false)
  // Read once the bar is used: the client names are needed to understand "Al Noor visa".
  const [used, setUsed] = useState(false)
  const session = `${store.me.id}:${store.me.role}`
  const current = useReportData<ClientStatusResult>(used ? '/reports/client-status?process=current' : null, session, '', TOPICS)
  const travelled = useReportData<ClientStatusResult>(used ? '/reports/client-status?travelled=true' : null, session, '', TOPICS)
  const currentRows = current.data?.rows ?? NO_ROWS
  const travelledRows = travelled.data?.rows ?? NO_ROWS
  const clients = useMemo(() => [...new Set([...currentRows, ...travelledRows].map(row => row.client).filter(Boolean))].sort(), [currentRows, travelledRows])
  // the recruiters and job titles on the rows, so "yuvaraj passport" or "welder visa" is understood
  const names = useMemo(() => namesOf([...currentRows, ...travelledRows], [...(current.data?.recruiters ?? []), ...(travelled.data?.recruiters ?? [])].map(person => person.name)),
    [currentRows, travelledRows, current.data, travelled.data])
  const ready = !!current.data && !!travelled.data
  const error = current.error || travelled.error

  const ask = (question: string) => {
    setUsed(true)
    setOpen(false)
    setText(question)
    setAsked(question)
    const found = understand(question, clients, names)
    setAnswer(found)
    setNotUnderstood(found ? '' : question)
  }
  const submit = (event: FormEvent) => { event.preventDefault(); if (text.trim()) ask(text) }
  // A question asked before the client names arrived is read again once they are in ("Al Noor visa" then finds Al Noor).
  // (and a recruiter's or a job's name, read as searched words until the names are in)
  const [asked, setAsked] = useState('')
  const shown = useMemo(() => answer && ready ? understand(asked, clients, names) ?? answer : answer,
    [answer, ready, asked, clients, names])
  // the candidates themselves, by name; "All client wise" is the whole Current process grouped by client
  const rows = useMemo(() => !shown ? NO_ROWS : answerRows(shown, currentRows, travelledRows),
    [shown, currentRows, travelledRows])
  const close = () => { setAnswer(null); setNotUnderstood(''); setText('') }
  const hints = suggestionsFor(text, clients, 8, names)

  return <section className="ra" aria-label="Ask a report">
    <form className="ra-bar" role="search" onSubmit={submit}>
      <MessageSquareText size={17} aria-hidden="true" className="ra-icon" />
      <input className="ra-input" value={text} placeholder="Ask anything: yuvaraj passport, welder visa, recruiter wise, a name…"
        aria-label="Ask a report" autoComplete="off" onFocus={() => { setUsed(true); setOpen(true) }}
        onBlur={() => setTimeout(() => setOpen(false), 150)} onChange={event => { setText(event.target.value); setOpen(true) }} />
      {text && <button type="button" className="ra-clear" aria-label="Clear" onClick={close}><X size={15} /></button>}
      <Button size="sm" type="submit" disabled={!text.trim()}>Show</Button>
      {open && hints.length > 0 && <ul className="ra-hints" role="listbox" aria-label="Suggestions">
        {hints.map(hint => <li key={hint} role="option" aria-selected="false">
          <button type="button" onMouseDown={event => event.preventDefault()} onClick={() => ask(hint)}>{hint}</button>
        </li>)}
      </ul>}
    </form>
    {slot && createPortal(<>
    {notUnderstood && <div role="status" className="ra-miss">
      <span><AlertCircle size={15} aria-hidden="true" /> “{notUnderstood}” was not understood. Try one of these:</span>
      <div className="ra-chips">{SUGGESTIONS.map(item => <button key={item} type="button" className="ra-chip" onClick={() => ask(item)}>{item}</button>)}</div>
    </div>}
    {shown && <div className="rm-panel ra-panel">
      <div className="ra-head">
        <h2>{shown.title}</h2>
        <div className="ra-actions">
          <ListExcel rows={rows} title={shown.title} disabled={!ready} />
          <Button size="sm" variant="ghost" onClick={close} aria-label="Close the answer"><X size={15} /> Close</Button>
        </div>
      </div>
      {error && <div role="alert" className="rm-alert cs-alert"><span><AlertCircle size={15} aria-hidden="true" />{error}</span>
        <button type="button" onClick={() => { current.refresh(); travelled.refresh() }}>Try again</button></div>}
      <ListTable key={shown.title} rows={rows} loading={!ready && !error} group={shown.group} searched={shown.search.length > 0} />
    </div>}
    </>, slot)}
  </section>
}

/** Exactly the Task report's table: S.No (the table adds it), DOC, Client, Candidate, Passport, Job title, Agency, Status, Remarks. */
const COLUMNS: Column<ClientStatusRow>[] = CLIENT_STATUS_COLUMNS.map(column => ({
  key: column.key, header: column.label, sortable: true,
  value: (row: ClientStatusRow) => column.key === 'client' ? row.client || NO_CLIENT : cellText(row, column.key),
  ...(WIDE.has(column.key) ? { minWidth: '11rem' } : {}),
  ...(column.key === 'name' ? { render: (row: ClientStatusRow) => <strong className="cs-name">{row.name}</strong> } : {}),
}))

const GROUP_NOUN: Record<Exclude<AskGroup, ''>, [string, string]> = { client: ['client', 'clients'], recruiter: ['recruiter', 'recruiters'], job: ['job title', 'job titles'], stage: ['stage', 'stages'], agency: ['agency', 'agencies'], month: ['month', 'months'] }
const GROUP_HEAD: Record<Exclude<AskGroup, ''>, string> = { client: 'Client', recruiter: 'Recruiter', job: 'Job title', stage: 'Stage', agency: 'Agency', month: 'Month' }
type GroupCount = { key: string; label: string; count: number }

/** A grouped answer's count table (S.No, the group, its candidates): a row opens that group's candidates below; again shows all. */
function GroupTable({ rows, group, chosen, onChoose }: { rows: ClientStatusRow[]; group: Exclude<AskGroup, ''>; chosen: string; onChoose: (key: string) => void }) {
  const counts = useMemo(() => groupCounts(rows, group), [rows, group])
  const columns: Column<GroupCount>[] = [
    { key: 'label', header: GROUP_HEAD[group], sortable: true, value: item => item.label, minWidth: '12rem',
      render: item => <button type="button" className="ra-group-link" aria-pressed={chosen === item.key} onClick={() => onChoose(item.key)}>{item.label}</button> },
    { key: 'count', header: 'Candidates', sortable: true, value: item => item.count, align: 'right' },
  ]
  if (counts.length < 2) return null
  return <div className="cs-table ra-groups">
    <DataTable compact gridLines rows={counts} columns={columns} rowKey={item => item.key} pageSize={100}
      rowClassName={item => chosen === item.key ? 'ra-group-chosen' : undefined} />
  </div>
}

function ListTable({ rows: all, loading, group, searched }: { rows: ClientStatusRow[]; loading: boolean; group: AskGroup; searched: boolean }) {
  const [chosen, setChosen] = useState('')
  const rows = useMemo(() => chosen && group ? all.filter(row => groupKey(row, group) === chosen) : all, [all, chosen, group])
  const clients = clientCount(rows)
  const groups = group && group !== 'client' ? new Set(rows.map(row => groupKey(row, group))).size : 0
  // grouped answers ("client wise", "recruiter wise"…): a line above each new group's first candidate
  const firsts = useMemo(() => new Set(group ? rows.filter((row, at) => at > 0 && groupKey(rows[at - 1], group) !== groupKey(row, group)) : []), [rows, group])
  return <>
    {!loading && group && <GroupTable rows={all} group={group} chosen={chosen} onChoose={key => setChosen(current => current === key ? '' : key)} />}
    {!loading && <div className="rm-foot" aria-live="polite"><span>{rows.length.toLocaleString()} {rows.length === 1 ? 'candidate' : 'candidates'}{rows.length ? ` · ${clients} ${clients === 1 ? 'client' : 'clients'}` : ''}{groups ? ` · ${groups} ${GROUP_NOUN[group as Exclude<AskGroup, ''>][groups === 1 ? 0 : 1]}` : ''}</span></div>}
    <div className="cs-table">
      <DataTable compact gridLines sticky maxHeight="60vh" pageSize={100} paginationPosition="top" loading={loading} rows={rows} columns={COLUMNS}
        rowKey={row => `${row.candidateId}:${row.applicationId ?? ''}`} rowClassName={row => firsts.has(row) ? 'ra-new-client' : undefined}
        empty={<EmptyState title="No candidates" description={searched ? 'No candidate matches those words. Check the spelling, or ask with fewer words.' : 'Nobody is at this step right now.'} />} />
    </div>
  </>
}

function ListExcel({ rows, title, disabled }: { rows: ClientStatusRow[]; title: string; disabled: boolean }) {
  return <ExcelButton size="sm" disabled={disabled || !rows.length}
    table={() => dataTableExcel(excelFileName(title.replace(/[^\w &+-]+/g, ' ').trim()), COLUMNS, rows, 'Candidates')} />
}
