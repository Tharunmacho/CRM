/**
 * "Set industry" in the Data Bank: a person fixes the Industry / sector of resumes the automatic sorting got wrong or could
 * not place (POST /api/candidates/industry-sector). Pure: no React, no network.
 *
 * The server marks the choice as set by a person, so the automatic sorting never overwrites it later.
 */

/** The select's value for "No industry" (clears the sector). Never a real option value: those come from the admin's list. */
export const NO_INDUSTRY = '__none__'

export interface IndustryOptionLike { value: string; label: string; active: boolean }

export interface IndustryBulkResult {
  updated: number
  changed?: number
  sector: string | null
  refused: { id: string; name: string; reason: string }[]
}

/** The active options of the industry list, in the admin's order, as [value, label]. */
export function industryChoices(options: readonly IndustryOptionLike[] | undefined): [string, string][] {
  return (options ?? []).filter(option => option.active).map(option => [option.value, option.label])
}

/** The request body for a select value: NO_INDUSTRY (or nothing) clears. Ids are de-duplicated. */
export function industryRequest(candidateIds: readonly string[], choice: string): { candidateIds: string[]; sector: string | null } {
  return { candidateIds: [...new Set(candidateIds)], sector: choice && choice !== NO_INDUSTRY ? choice : null }
}

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`

/** The dialog title for this many candidates. */
export function industryDialogTitle(count: number): string {
  return count === 1 ? 'Set industry' : `Set industry for ${count} candidates`
}

/** What the person is told afterwards: how many were updated, and why any were left as they were. */
export function industryResultMessage(result: IndustryBulkResult, label: string | null): { text: string; tone: 'ok' | 'warn' } {
  const target = label ? `“${label}”` : 'no industry'
  const done = result.updated > 0 ? `${plural(result.updated, 'candidate')} set to ${target}.` : 'Nobody was changed.'
  const refused = result.refused.length > 0
    ? ` ${plural(result.refused.length, 'candidate')} left as they were: ${result.refused[0].reason}`
    : ''
  return { text: `${done}${refused}`, tone: result.refused.length > 0 || result.updated === 0 ? 'warn' : 'ok' }
}
