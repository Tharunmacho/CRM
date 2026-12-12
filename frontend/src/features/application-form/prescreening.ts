/**
 * Candidate-level Prescreening: stage 1 for a candidate with no client or job yet. The owner's rule: Prescreening is open to everyone
 * WITHOUT a client and a job (save feedback, decline, reject, move on); a client AND a job are mandatory from stage 2, so only
 * "Move to next stage" needs them. Plain data in, plain data out (no imports from the app), so the rules are tested without a browser.
 * The server enforces the same rule (`POST /api/candidates/{id}/prescreen`, `backend/app/services/prescreening.py`).
 */
import type { StageRow } from './process-stages'

export type PrescreenState = 'not_started' | 'in_progress' | 'declined' | 'rejected' | 'on_job'
export type PrescreenAction = 'save' | 'decline' | 'reject' | 'reopen' | 'forward'

/** What GET /candidates/{id}/prescreen answers. */
export interface PrescreenInfo {
  state: PrescreenState
  feedback: string
  savedAt: string | null
  decidedAt: string | null
  canWork: boolean
}

export const STAGE_2_LOCK_TEXT = 'Choose a job to move to stage 2 (the client is optional)'
export const NEED_CLIENT_AND_JOB = 'Choose the job: it is required from stage 2. The client is optional and fills in from the job.'

/** The chip beside the stage title. */
export function prescreenChip(state: PrescreenState): { label: string; tone: 'idle' | 'busy' | 'bad' } {
  if (state === 'in_progress') return { label: 'In progress', tone: 'busy' }
  if (state === 'declined') return { label: 'Declined', tone: 'bad' }
  if (state === 'rejected') return { label: 'Rejected', tone: 'bad' }
  return { label: 'Not started', tone: 'idle' }
}

/** One line under the title that says where the candidate is. */
export function prescreenLine(state: PrescreenState): string {
  if (state === 'declined') return 'The candidate is on the Declined tab of Tasks.'
  if (state === 'rejected') return 'The candidate is on the Rejected tab of Tasks.'
  if (state === 'in_progress') return 'Feedback is saved. Decline, reject, or move the candidate to the next stage when you are ready.'
  return 'Prescreening needs no client or job. Decline, reject, or move the candidate to the next stage.'
}

/** Why "Move to next stage" cannot be pressed yet, or an empty string when it can. Only the job is needed: the client is optional (the job says whose it is). */
export function forwardBlocker(input: { clientId: string; orderId: string; feedback: string }): string {
  if (!input.orderId) return STAGE_2_LOCK_TEXT
  return ''
}

export interface JobChoice { orderId: string; title: string; openings: number | null; status: string }
export interface ClientChoice { id: string; jobs: JobChoice[] }

/**
 * The jobs a candidate can be put on first, filled / closed / on-hold ones after them (disabled, with the reason). With a client chosen these are
 * its jobs; with no client (it is optional) they are every client's jobs, each carrying its client so picking one fills the client in.
 */
export function jobChoices<T extends JobChoice>(clients: readonly { id: string; jobs: T[] }[], clientId: string, reasonOf: (job: T) => string): { job: T; reason: string; clientId: string }[] {
  const pool = clientId ? clients.filter((item) => item.id === clientId) : clients
  const rows = pool.flatMap((client) => client.jobs.map((job) => ({ job, clientId: client.id, reason: reasonOf(job) }))).map((row, index) => ({ ...row, index }))
  return rows.sort((a, b) => Number(Boolean(a.reason)) - Number(Boolean(b.reason)) || a.index - b.index).map(({ job, reason, clientId: owner }) => ({ job, reason, clientId: owner }))
}

/** The client of a job, for filling in the Client picker after a job is picked with no client chosen ('' when unknown). */
export function clientOfJob(clients: readonly { id: string; jobs: { orderId: string }[] }[], orderId: string): string {
  return clients.find((client) => client.jobs.some((job) => job.orderId === orderId))?.id ?? ''
}

/** The request body of one action. Only "forward" carries the job; the others never need a client or job. */
export function prescreenBody(action: PrescreenAction, feedback: string, orderId = ''): { action: PrescreenAction; feedback?: string; orderId?: string } {
  const text = feedback.trim()
  return {
    action,
    ...(text ? { feedback: text } : {}),
    ...(action === 'forward' && orderId ? { orderId } : {}),
  }
}

/** The server's sentence, or a plain one when there is none. */
export function prescreenFailure(message: string | undefined | null, action: PrescreenAction): string {
  const text = (message ?? '').trim()
  if (text && !/^(failed to fetch|network|load failed|request failed)/i.test(text)) return text
  if (action === 'reopen') return 'The candidate could not be reopened. Check the connection and try again.'
  return action === 'forward' ? 'The candidate could not be moved to the next stage. Check the connection and try again.' : 'This could not be saved. Check the connection and try again.'
}

/**
 * The stage grid of a candidate with no job: stage 1 (Prescreening) is the open one, stages 2-13 stay locked ("client and job are required
 * from stage 2"). With a placement the rows come from the server unchanged.
 */
export function prescreenRows(rows: StageRow[], open: boolean, state: PrescreenState = 'not_started'): StageRow[] {
  if (!open) return rows
  const ended = state === 'declined' || state === 'rejected'
  return rows.map((row) => row.stage !== 1 ? row
    : ended ? { ...row, key: 'failed', icon: 'alert', chip: 'Failed', openable: false }
      : { ...row, key: 'current', icon: 'unlock', chip: 'In progress', openable: false })
}
