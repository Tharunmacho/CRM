/**
 * A candidate's one job title, as the screens word it. The server works the title out (the job they prefer, else the most recent
 * job of the work experience, else the resume, the e-mail or WhatsApp message the resume came with, the skills) unless staff typed
 * their own, which no automatic update replaces. Clearing it hands the title back to the server.
 *
 * Pure and import-free, so its test loads it on its own (the sources are typed as plain strings for that reason).
 */

/** What an empty job title says, as a tooltip and in the edit dialog. */
export const NO_JOB_TITLE = 'No job title found in the profile, resume or message'
/** The edit dialog, when the title goes back to the automatic one on saving. */
export const AUTOMATIC_ON_SAVE = 'Worked out automatically when you save'
/** The edit dialog, when the typed title is saved as staff's own. */
export const MANUAL_ON_SAVE = 'Saves as set by staff: automatic updates will not change it'

const WORKED_OUT: Record<string, string> = {
  experience: 'Worked out from the most recent job in the work experience',
  resume: 'Worked out from the resume',
  email: 'Worked out from the email the resume came with',
  whatsapp: 'Worked out from the WhatsApp message the resume came with',
  skills: 'Worked out from the skills',
}

/** "  head   chef " reads as "head chef"; nothing at all reads as ''. */
export function normalizeJobTitle(value: string | null | undefined): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
}

/**
 * Where the title came from, in words. A preferred job needs none (it is the job they asked for). A title staff set is not
 * flagged in a table cell, only where a source line is shown ('line'): the profile and the edit dialog.
 */
export function jobTitleNote(source: string | null | undefined, place: 'cell' | 'line' = 'line'): string {
  if (source === 'manual') return place === 'line' ? 'Set by staff' : ''
  return (source && WORKED_OUT[source]) || ''
}

/**
 * The `jobTitle` to send with a candidate save, or undefined to leave it out. Leaving it out keeps the title as it is: sending it
 * on every save would freeze an automatic title as staff's own. A changed title is staff's own; an emptied one (or "Use
 * automatic") is null, which the server answers with the automatic title.
 */
export function jobTitleUpdate(original: string | null | undefined, edited: string | null | undefined, useAutomatic = false): string | null | undefined {
  if (useAutomatic) return null
  const next = normalizeJobTitle(edited)
  if (next === normalizeJobTitle(original)) return undefined
  return next || null
}

/** The line under the edit dialog's Job title box, and whether it offers "Use automatic" (only for a title that is staff's own). */
export function jobTitleFieldNote(original: string | null | undefined, source: string | null | undefined, edited: string, useAutomatic: boolean): { note: string; offerAutomatic: boolean } {
  const change = jobTitleUpdate(original, edited, useAutomatic)
  if (change === null) return { note: AUTOMATIC_ON_SAVE, offerAutomatic: false }
  if (typeof change === 'string') return { note: MANUAL_ON_SAVE, offerAutomatic: true }
  if (!normalizeJobTitle(original)) return { note: NO_JOB_TITLE, offerAutomatic: false }
  return { note: jobTitleNote(source, 'line'), offerAutomatic: source === 'manual' }
}

/** GET /candidates/job-title-options as a clean list: text only, trimmed, each title once (the server sends them A to Z). */
export function jobTitleOptions(data: unknown): string[] {
  const titles = data && typeof data === 'object' ? (data as { titles?: unknown }).titles : undefined
  if (!Array.isArray(titles)) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const value of titles) {
    const title = typeof value === 'string' ? normalizeJobTitle(value) : ''
    if (!title || seen.has(title.toLowerCase())) continue
    seen.add(title.toLowerCase())
    out.push(title)
  }
  return out
}
