import { isAdminLevel } from '@/shared/model/role-labels'
/**
 * Data Bank pools and the wording around candidates that are still waiting for a recruiter. The Data Bank holds only candidates
 * with no job in progress and no flight (never mapped, unmapped, declined, rejected or moved off a job): mapping a candidate takes
 * them out, closing that job puts them back. So there is no "No order yet" pool: the whole bank is that.
 */

export type DataBankPool = 'all' | 'declined' | 'rejected' | 'not_interested' | 'unassigned' | 'needs_review'

/** What GET /candidates/pool-counts answers: each pool of the Data Bank (`all` = the whole bank, the Resumes card). */
export interface PoolCounts {
  all: number
  declined: number
  rejected: number
  not_interested: number
  unassigned: number
  needs_review: number
}

/** A pool named in a link (the dashboard, the staff screen); an old `?pool=unmapped` link, or any other, opens the whole Data Bank. */
export const poolFromLink = (raw: string | null | undefined): DataBankPool =>
  raw === 'declined' || raw === 'rejected' || raw === 'needs_review' || raw === 'unassigned' || raw === 'not_interested' ? raw : 'all'

export interface AssignWaitingResult {
  assigned: number
  reviewCleared: number
  remaining: number
}

/**
 * Data Bank filter labels in display order, each with its server key
 * (`owner` is filtered through the dedicated `staff` id parameter instead). In the Data Bank `order` and `stage` are the LAST job a
 * candidate was mapped to and the stage it ended at (nobody in the bank is on a job).
 */
export const PRD_COLUMNS = [
  { key: 'name', label: 'Name' },
  { key: 'phone', label: 'Phone' },
  { key: 'job_title', label: 'Job title' },
  { key: 'industry', label: 'Industry' },
  { key: 'sector', label: 'Sector' },
  { key: 'experience', label: 'Experience' },
  { key: 'passport', label: 'Passport' },
  { key: 'source', label: 'Source' },
  { key: 'owner', label: 'Recruiter' },
  { key: 'order', label: 'Last job' },
  { key: 'last_client', label: 'Last client' },
  { key: 'stage', label: 'Last stage' },
  { key: 'status', label: 'Status' },
  { key: 'added', label: 'Date added' },
] as const

/**
 * Where an old Data Bank link with a travel filter goes now: travelled candidates are never in the Data Bank (they have their own
 * Travelled page), so `?travelled=yes` opens that page and any other travel value is simply dropped. Null when the link has none.
 */
export function travelLinkTarget(search: string): string | null {
  const params = new URLSearchParams(search)
  const travelled = params.get('travelled')
  if (travelled === null) return null
  if (travelled === 'yes') return '/travelled'
  params.delete('travelled')
  const rest = params.toString()
  return rest ? `/data-bank?${rest}` : '/data-bank'
}

/** How many of the filter controls currently narrow the list (column filters, staff, skills, coverage). */
export function activeFilterCount(columnFilters: Record<string, string>, staff: string, skills: string[], skillStatus: string): number {
  const columns = Object.entries(columnFilters).filter(([key, value]) => key !== 'owner' && value.trim()).length
  return columns + (staff ? 1 : 0) + skills.length + (skillStatus !== 'all' ? 1 : 0)
}

/** What the Assigned-to column shows when a candidate has no recruiter (the server filters on this label too). */
export const NEEDS_ASSIGNMENT_LABEL = 'Needs assignment'

/** What an empty recruiter reads as in a table. Muted, never a name. */
export const NOT_ASSIGNED_LABEL = 'Not assigned'

export const ownerLabel = (name?: string | null): string => name?.trim() || NOT_ASSIGNED_LABEL

/** Pool counts honour the same optional staff scope as the list. */
export const poolCountsPath = (staff?: string, bankContext = false): string => {
  const params = new URLSearchParams()
  if (staff) params.set('staff', staff)
  if (bankContext) params.set('bank_context', 'true')
  return params.size ? `/candidates/pool-counts?${params}` : '/candidates/pool-counts'
}

/** Choosing the pool that is already active returns to everyone, so a summary card toggles its filter. */
export const togglePool = (current: DataBankPool, target: DataBankPool): DataBankPool =>
  current === target ? 'all' : target

export const canAssignWaiting = (counts: Pick<PoolCounts, 'unassigned'> | null | undefined, allowed: boolean): boolean =>
  allowed && (counts?.unassigned ?? 0) > 0

export const assignWaitingLabel = (waiting: number, busy = false): string =>
  busy ? 'Assigning…' : `Assign waiting candidates (${waiting})`

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

export function assignWaitingMessage(result: AssignWaitingResult): { text: string; tone: 'ok' | 'warn' } {
  if (result.assigned === 0) {
    return { text: 'No recruiter was available to take them. Candidates stay unassigned until you choose a recruiter.', tone: 'warn' }
  }
  const rest = result.remaining > 0 ? ` ${plural(result.remaining, 'candidate')} still not assigned.` : ''
  return { text: `Assigned ${plural(result.assigned, 'waiting candidate')}.${rest}`, tone: result.remaining > 0 ? 'warn' : 'ok' }
}

/** What POST /api/candidates/unassign answers. */
export interface UnassignResult {
  unassigned: number
  alreadyUnassigned: number
  refused: { id: string; name: string; reason: string }[]
}

/** Only an admin or MD takes a candidate back from a recruiter, and only one who has a recruiter. */
export const canUnassignCandidate = (role: string | undefined, ownerId: string | null | undefined): boolean => isAdminLevel(role) && Boolean(ownerId?.trim())

/** The confirmation before making candidates "Not assigned": who they leave and what follows. */
export function unassignCopy(count: number, name?: string, ownerName?: string): { title: string; lines: string[]; confirmLabel: string } {
  const one = count === 1
  const who = one ? (name || 'This candidate') : plural(count, 'candidate')
  const from = one && ownerName ? ownerName : 'their recruiter'
  return {
    title: one ? 'Make this candidate unassigned' : `Make ${count} candidates unassigned`,
    lines: [
      `${who} will be taken back from ${from} and will not be assigned to anyone.`,
      `They go back to Not assigned, where you can choose a recruiter or use Assign waiting candidates. Follow-up reminders and untouched initial calls of ${one && ownerName ? ownerName : 'the recruiter'} are removed.`,
      'Candidates who are on an order or have open stage work stay with their recruiter: reassign them instead.',
    ],
    confirmLabel: one ? 'Make unassigned' : `Make ${count} unassigned`,
  }
}

/** The toast after the server answered: what was freed and what stayed, with the server's reasons. */
export function unassignMessage(result: UnassignResult): { text: string; tone: 'ok' | 'warn' } {
  const done = result.unassigned > 0 ? `${plural(result.unassigned, 'candidate')} made unassigned.` : 'Nobody was changed.'
  const already = result.alreadyUnassigned > 0 ? ` ${plural(result.alreadyUnassigned, 'candidate')} had no recruiter already.` : ''
  const refused = result.refused.length > 0 ? ` ${result.refused.map((item) => item.reason).join(' ')}` : ''
  return { text: `${done}${already}${refused}`, tone: result.refused.length > 0 || result.unassigned === 0 ? 'warn' : 'ok' }
}

export function emptyPoolCopy(pool: DataBankPool): { title: string; description: string } | null {
  switch (pool) {
    case 'declined':
      return { title: 'No declined candidates', description: 'Candidates who declined at the initial call or during recruitment appear here.' }
    case 'rejected':
      return { title: 'No rejected candidates', description: 'Candidates rejected at the initial call or during recruitment appear here.' }
    case 'not_interested':
      return { title: 'Nobody is marked not interested', description: 'Candidates who are not interested show up here, so you can offer them another order later.' }
    case 'unassigned':
      return { title: 'No candidates are waiting for a recruiter', description: 'New candidates stay here until the admin assigns a recruiter.' }
    case 'needs_review':
      return { title: 'Nothing needs review', description: 'Candidates with missing details or document problems show up here until a recruiter checks them.' }
    default:
      return null
  }
}
