import { ArrowRight, ChevronDown, Ban, Globe, SendHorizontal, Trash2, UserRound, UserX } from 'lucide-react'
import { useEffect, useRef, useState, type KeyboardEvent } from 'react'
import { cn } from '@/shared/lib/cn'
import { countryCode } from '@/shared/lib/country-flag'
import { Button } from '@/shared/ui/primitives'
import { Dialog } from '@/shared/ui/overlay'
import { useAutoGrow } from '@/shared/ui/use-auto-grow'
import { Link } from 'react-router-dom'
import { applicationFormHref } from '@/features/application-form/form-model'
import { RecordIdentity } from '@/shared/ui/workspace'
import { agencyLabel, clockTime, closedRowsOf, countryCell, isClosed, nothingYet, noteWhen, notesNewestFirst, PENDING_NOTE, rowAction, sendNote, staffPlace, taskColumnsFor, widthsWithSpare, todayChips, todayPlace, type DailyNote, type TaskRow } from '@/features/daily-work/daily-work-model'
import { getNoteDraft, noteDraftKey, setNoteDraft } from '@/features/daily-work/note-drafts'
import { DELETE_NOTE_HINT, DELETE_NOTE_LABEL, DELETE_NOTE_TITLE } from '@/features/daily-work/note-delete-model'
import { OwnerTag } from './task-identity'
import { CallDialog } from '@/features/candidates/components/call-dialog'
import {
  AgencyCell, ClientCell, DocCell, PositionCellView, RemarkCell, RowMenu, ScrollEdges, StageCell, columnLayout,
} from './daily-table'

/**
 * One list for every recruiter's candidates, with what happened to each of them today. The columns and their widths are
 * TASK_LIST_COLUMNS in the daily-work model (S NO, DOC, CLIENT, JOB, CANDIDATE, Recruiter, AGENCY, STAGE, TODAY, REMARKS, NOTES, actions): the widths add
 * up to 1108px for a supervisor (1021px for a recruiter) without TODAY and are used as percentages, so the table always fills its panel (1111px at a 1440px
 * window with the sidebar open) and never scrolls sideways; under 1100px of panel width the list is a stack of cards instead. Headers and cells are
 * centred; text wraps (the full text is the tooltip) instead of being cut with an ellipsis. The rows arrive sorted by DOC (taskRows). A candidate
 * whose placement ended (Declined, Rejected, Travelled) shows its outcome in STAGE and a dash in TODAY; DOC, REMARKS and NOTES are filled in and edited exactly as on a current row (saved by placement, since there is no open task) and show everything the recruiters wrote.
 * TODAY is a column of its own only when the panel holds the whole plan (`todayPlace`); on a narrower table its chip sits in the STAGE cell, under the
 * stage chip and its dashes, and a phone card has a TODAY row.
 * NOTES is a column of its own at every width and REMARKS holds only the select (a remark and a note are different things: the remark is the candidate's
 * status line, notes are free text kept as a list): the NOTES cell has an always-visible input at the top (Enter saves, Shift+Enter is a new line, Escape clears;
 * only for people who may work the candidate) and below it the latest note, each with its time ("11:40", or "18 Nov 09:15" on an earlier
 * day), its author and its text; every note is shown in full (no height cap, no inner scroll box): the cell and the row grow with the notes. In the cards NOTES is a row of its own.
 * Every note has a small "Delete note" button for the people who may delete it (`canDeleteNote`: the note's author, the candidate's recruiter, Admin and
 * MD; the server enforces the same rule); it asks first in a small dialog, then `onDeleteNote` hides the note at once (the screen restores it and says so
 * when the server refuses). The Remarks dropdown's first entry, "Select remark", empties the cell through `onClearRemark`.
 * The look is src/styles/tasks-table.css.
 */
export interface TaskTableProps {
  rows: TaskRow[]
  zone?: string
  supervisor: boolean
  staffName: (id: string) => string | undefined
  canWork: (row: TaskRow) => boolean
  onOpen: (row: TaskRow) => void
  onViewStage: (row: TaskRow) => void
  onProfile: (row: TaskRow) => void
  /** Save the date of commencement typed in the DOC cell (null clears it). */
  onSaveDoc: (row: TaskRow, iso: string | null) => Promise<void>
  onRemark: (row: TaskRow, text: string) => Promise<void>
  /** "Select remark": the candidate's remark cell reads empty again (the notes and the history stay). */
  onClearRemark?: (row: TaskRow) => Promise<void>
  /** A note typed in the NOTES cell (kind "note": never the remark). Rejects with the server's message. Without it no cell has an input. */
  onAddNote?: (row: TaskRow, text: string) => Promise<void>
  /** The signed-in person's name, shown on a note until the server has answered. */
  authorName?: string
  /** Whether this person may delete this note; without it no note has a delete button. */
  canDeleteNote?: (row: TaskRow, note: DailyNote) => boolean
  /** Delete the note: the screen hides it at once and reports a failure itself. */
  onDeleteNote?: (row: TaskRow, note: DailyNote) => void
  /** The filter-bar tab this table belongs to, and whether the next view is still loading (the rows are then the previous ones). */
  labelledBy?: string
  busy?: boolean
}

/** The scroll viewport's width determines which columns fit. 0 until measured. */
function useTableWidth() {
  const [element, setElement] = useState<HTMLTableElement | null>(null)
  const [width, setWidth] = useState(0)
  useEffect(() => {
    const viewport = element?.parentElement
    if (!viewport) return
    const read = () => setWidth(viewport.clientWidth)
    read()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(read)
    observer.observe(viewport)
    return () => observer.disconnect()
  }, [element])
  return [setElement, width] as const
}

const noteLine = (note: { at: string; by: string; body: string }, zone?: string) => `${clockTime(note.at, zone)} ${note.by} - ${note.body}`

/** The small trash button of one note. Same label for everyone; the time and author are in the tooltip. */
function NoteDeleteButton({ note, zone, onAsk }: { note: DailyNote; zone?: string; onAsk: () => void }) {
  return (
    <button type="button" className="tw-note-del" aria-label={DELETE_NOTE_LABEL} title={`${DELETE_NOTE_LABEL}: ${noteLine(note, zone)}`} onClick={onAsk}>
      <Trash2 size={13} aria-hidden="true" />
    </button>
  )
}

interface NotesCellProps {
  row: TaskRow; zone?: string; canAdd: boolean; authorName?: string
  onAdd?: (row: TaskRow, text: string) => Promise<void>
  mayDelete?: (row: TaskRow, note: DailyNote) => boolean
  onAsk?: (row: TaskRow, note: DailyNote) => () => void
}

/** The NOTES cell: the input (people who may work the candidate), then every note newest first, in full: the list grows with the notes and never scrolls inside the cell. */
export function NotesCell({ row, zone, canAdd, authorName, onAdd, mayDelete, onAsk }: NotesCellProps) {
  // What was typed stays in the box when the table is drawn again (see note-drafts.ts); it goes when the note is saved or cleared.
  const draftKey = noteDraftKey(authorName, row.candidateId)
  const [text, setTextState] = useState(() => getNoteDraft(draftKey))
  const setText = (value: string) => { setTextState(value); setNoteDraft(draftKey, value) }
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [pending, setPending] = useState<DailyNote[]>([])
  const [expanded, setExpanded] = useState(false)
  const box = useRef<HTMLTextAreaElement>(null)
  const typing = canAdd && !!onAdd
  useAutoGrow(box, text, { minRows: 1, maxRows: 3, enabled: typing && expanded })
  const history = [...pending, ...notesNewestFirst(row.notes ?? row.todayNotes)]
  const note = history[0]
  const submit = async () => {
    if (!onAdd || saving) return
    const typed = text
    if (!typed.trim()) return
    // The box empties at once, but the saved copy of the draft stays until the server has the note: a failure (or a table redrawn meanwhile) gives it back.
    setSaving(true); setError(''); setTextState('')
    const result = await sendNote(typed, (body) => onAdd(row, body), {
      pending: (note) => setPending((list) => [note, ...list]),
      settled: (note) => setPending((list) => list.filter((item) => item.id !== note.id)),
    }, authorName)
    if (result.error) { setError(result.error); setText(result.body) } else { setNoteDraft(draftKey, ''); setExpanded(false) }
    setSaving(false)
    if (result.error) window.setTimeout(() => box.current?.focus(), 0)
  }
  const onKey = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void submit() }
    else if (event.key === 'Escape' && text) { event.preventDefault(); event.stopPropagation(); setText(''); setError('') }
  }
  return (
    <details className="tw-notes-cell" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
      <summary className="tw-note-trigger" aria-label={`Notes for ${row.candidate}`}>
        <span className="tw-note-body">{note?.body || (typing ? 'Add a note' : 'No notes')}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </summary>
      {typing && (
        <div className="tw-note-add">
          <textarea ref={box} className="tw-note-input" rows={1} value={text} placeholder="Add a note…" maxLength={10000} disabled={saving}
            aria-label={`Add a note for ${row.candidate}`} aria-invalid={error ? true : undefined} onChange={(event) => { setText(event.target.value); if (error) setError('') }} onKeyDown={onKey} />
          <button type="button" className="tw-note-send" aria-label={`Save note for ${row.candidate}`} title="Save note (Enter)" disabled={saving || !text.trim()} onClick={() => void submit()}>
            <SendHorizontal size={14} aria-hidden="true" />
          </button>
        </div>
      )}
      {error && <p className="tw-note-error" role="alert">{error}</p>}
      {note ? (
        <ul className="tw-note-list" aria-label={`Note history for ${row.candidate}`}>
          {history.map(note => <li key={note.id} className={cn(note.id.startsWith(PENDING_NOTE) && 'is-pending')}>
              <div className="tw-note-head">
                <span className="tw-note-when"><time dateTime={note.at}>{noteWhen(note.at, zone)}</time><small>{note.by}</small></span>
                {!note.id.startsWith(PENDING_NOTE) && onAsk && mayDelete?.(row, note) && <NoteDeleteButton note={note} zone={zone} onAsk={onAsk(row, note)} />}
              </div>
              <p className="tw-note-body">{note.body}</p>
            </li>)}
        </ul>
      ) : null}
    </details>
  )
}

/** The TODAY chips of a candidate: what was done today (called, stage moved, a note), or "Nothing yet". */
function TodayChips({ row, zone, inStage }: { row: TaskRow; zone?: string; inStage?: boolean }) {
  const chips = todayChips(row, zone)
  const noteTime = notesNewestFirst(row.todayNotes)[0]?.at
  return (
    <span className={cn('tw-today', inStage && 'is-in-stage')}>
      {chips.map((chip) => <span key={chip.key} className="tw-chip" title={chip.text}>{chip.key === 'moved' ? chip.text.replace(/^Stage moved/, 'Moved') : chip.text}</span>)}
      {nothingYet(row.today) && <span className="tw-chip is-none" title="Nothing was done for this candidate today">Nothing yet</span>}
      {row.today.remarked && chips.length === 0 && (noteTime
        ? <span className="tw-chip" title="Latest note today">Note {clockTime(noteTime, zone)}</span>
        : <span className="tw-chip" title="Remark set today">Remark{row.remark?.at && ` ${clockTime(row.remark.at, zone)}`}</span>)}
    </span>
  )
}

export function TaskTable({ rows, zone, supervisor, staffName, canWork, onOpen, onViewStage, onProfile, onSaveDoc, onRemark, onClearRemark, onAddNote, authorName, canDeleteNote, onDeleteNote, labelledBy, busy }: TaskTableProps) {
  const [measure, panelWidth] = useTableWidth()
  const [asking, setAsking] = useState<{ row: TaskRow; note: DailyNote } | null>(null)
  // A candidate with no job yet can be declined or rejected right from the row: no client or job is needed before Forwarded to client (stage 2).
  const [calling, setCalling] = useState<{ id: string; interested: 'no' | 'rejected' } | null>(null)
  const mayDelete = (row: TaskRow, note: DailyNote) => !!onDeleteNote && !!canDeleteNote?.(row, note)
  const ask = (row: TaskRow, note: DailyNote) => () => setAsking({ row, note })
  const place = todayPlace(supervisor, panelWidth)
  // As the panel narrows: TODAY folds into STAGE first, then a supervisor's Recruiter folds under the candidate's name (staffPlace); the horizontally scrolling list has room for both columns.
  const staff = staffPlace(supervisor, panelWidth)
  const columns = taskColumnsFor(supervisor, place !== 'stage', closedRowsOf(rows), staff !== 'candidate')   // ended rows: a wider STAGE, and no TODAY column when every row ended
  const showToday = columns.some((c) => c.key === 'today')
  // REMARKS and NOTES take the room the panel has beyond the minimum plan (widthsWithSpare); every other column keeps its measured width.
  const widths = widthsWithSpare(columns, panelWidth)
  const effective = columns.map((c) => ({ ...c, width: widths[c.key] }))
  const layout = columnLayout(effective)
  return (
    <ScrollEdges tableWidth={layout.minWidth} label="Candidates, scroll sideways for more columns" labelledBy={labelledBy} busy={busy}>
      <table ref={measure} className="dw-table dw-main tw-table" aria-label="Candidates">
        <colgroup>{effective.map((c) => <col key={c.key} style={{ width: layout.share(c) }} />)}</colgroup>
        <thead><tr>{columns.map((c) => <th key={c.key} scope="col" title={c.tip} className={cn(c.key === 'actions' && 'is-actions')}>{c.quiet ? <span className="sr-only">{c.title}</span> : c.title}</th>)}</tr></thead>
        <tbody>
          {rows.map((row, index) => {
            const name = staffName(row.ownerId)
            const action = rowAction(row)
            const closed = isClosed(row)
            const noCountry = countryCell(row, countryCode).names.length === 0
            const { called, moved } = row.today
            const work = canWork(row)   // a row whose placement ended is edited like any other: remark, notes and DOC (by placement, see the ended-remarks endpoints)
            return (
              <tr key={row.candidateId} className={cn('dw-row', closed && 'is-closed')}>
                <td className="is-num tnum" data-label="S NO">{index + 1}</td>
                <td data-label="D O C" className={cn(!row.commencementDate && !(work && row.applicationId) && 'is-empty')}><DocCell item={row} canAdd={work} onSave={(iso) => onSaveDoc(row, iso)} /></td>
                <td data-label="CLIENT" className={cn(!row.client && 'is-empty')}><ClientCell item={row} country /></td>
                <td data-label="JOB TITLE" className={cn(!row.position && 'is-empty')}><PositionCellView item={row} /></td>
                <td data-label="CANDIDATE NAME">
                  <Link to={applicationFormHref(row.candidateId, null, row.applicationId)} aria-label={`Open application form for ${row.candidate}`}>
                    <RecordIdentity name={row.candidate} />
                  </Link>
                  {staff === 'candidate' && name && <span className="tw-owner-line" title={`Recruiter: ${name}`}>{name}</span>}
                </td>
                {supervisor && staff !== 'candidate' && <td data-label="RECRUITER">{name ? <OwnerTag name={name} /> : <span className="dw-none">—</span>}</td>}
                <td data-label="AGENCY" className={cn(!agencyLabel(row) && 'is-empty')}><AgencyCell item={row} /></td>
                <td data-label="STAGE"><StageCell item={row} zone={zone} />{place === 'stage' && !closed && <TodayChips row={row} zone={zone} inStage />}</td>
                {showToday && (
                  <td data-label="TODAY" className={cn(closed && 'is-empty')}>
                    {closed ? <span className="dw-none" title="Nothing is worked on a candidate whose placement ended">—</span> : <TodayChips row={row} zone={zone} />}
                  </td>
                )}
                <td data-label="REMARKS" className={cn(!row.remark && !work && 'is-empty')}>
                  <RemarkCell item={row} canWork={work} onSave={(text) => onRemark(row, text)} onClear={onClearRemark && (row.taskId || closed) ? () => onClearRemark(row) : undefined} />
                </td>
                <td data-label="NOTES" className={cn(!work && !(row.notes ?? row.todayNotes)?.length && 'is-empty')}>
                  <NotesCell row={row} zone={zone} canAdd={work && (!!row.taskId || closed)} authorName={authorName} onAdd={onAddNote} mayDelete={mayDelete} onAsk={ask} />
                </td>
                <td data-label="Actions" className="is-actions">
                  <div className="dw-actions">
                    <Button size="sm" variant={called || moved || closed ? 'secondary' : 'primary'} className="dw-act" onClick={() => onOpen(row)}
                      aria-label={`${action} ${row.candidate}`}>{action}</Button>
                    <RowMenu candidate={row.candidate} items={[
                      ...(row.applicationId ? [{ label: 'View stage', icon: ArrowRight, onSelect: () => onViewStage(row) }] : []),
                      { label: 'Open candidate profile', icon: UserRound, onSelect: () => onProfile(row) },
                      ...(noCountry && !closed ? [{ label: 'Add preferred country', icon: Globe, onSelect: () => onProfile(row) }] : []),
                      ...(!row.applicationId && !closed && work ? [
                        { label: 'Not interested (declined)', icon: UserX, onSelect: () => setCalling({ id: row.candidateId, interested: 'no' }) },
                        { label: 'Rejected (not suitable)', icon: Ban, onSelect: () => setCalling({ id: row.candidateId, interested: 'rejected' }) },
                      ] : []),
                    ]} />
                  </div>
                </td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <CallDialog open={!!calling} candidateId={calling?.id ?? ''} initialInterested={calling?.interested ?? ''} onClose={() => setCalling(null)} />
      <Dialog open={!!asking} onClose={() => setAsking(null)} title={DELETE_NOTE_TITLE} description={DELETE_NOTE_HINT} width="sm"
        footer={<>
          <Button onClick={() => setAsking(null)}>Keep note</Button>
          <Button variant="danger" onClick={() => { const target = asking; setAsking(null); if (target) onDeleteNote?.(target.row, target.note) }}>
            <Trash2 size={15} aria-hidden="true" />{DELETE_NOTE_LABEL}
          </Button>
        </>}>
        {asking && <blockquote className="tw-note-quote"><small>{clockTime(asking.note.at, zone)} &middot; {asking.note.by} &middot; {asking.row.candidate}</small><p>{asking.note.body}</p></blockquote>}
      </Dialog>
    </ScrollEdges>
  )
}
