/** Staff can edit an automatic title or return it to the title calculated by the server. */
export const REVIEW_JOB_TITLE = 'Review job title'
export function fromResumeIntake(candidate: { source?: string; sourceDetail?: string | null }): boolean {
  return candidate.source === 'email' || candidate.source === 'whatsapp'
    || /^(email_message|whatsapp_message):/.test(candidate.sourceDetail ?? '')
}

/** What to do when an intake candidate has no job title. */
export const NO_JOB_TITLE = 'Review the resume and enter the job title in the candidate edit form'

/** "  head   chef " reads as "head chef"; nothing at all reads as ''. */
export function normalizeJobTitle(value: string | null | undefined): string {
  return typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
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

/** Show "Use automatic" when there is a saved or newly typed manual title to undo. */
export function canUseAutomaticJobTitle(original: string | null | undefined, source: string | null | undefined, edited: string, useAutomatic: boolean): boolean {
  const change = jobTitleUpdate(original, edited, useAutomatic)
  return typeof change === 'string' || (change === undefined && source === 'manual' && Boolean(normalizeJobTitle(original)))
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
