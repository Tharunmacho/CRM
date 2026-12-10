/** My new is an explicit link to the recruiter's own new candidates. Everyone is the default. */
export function startsOnMyNew(role: string | undefined, ownId: string, staffParam: string, poolParam: string | null): boolean {
  return role === 'staff' && staffParam === ownId && !poolParam
}

/** An explicit pool (including "all") replaces the default new-candidate view. */
export function bankScopeParams(previous: URLSearchParams, staff: string, pool: string | null): URLSearchParams {
  const next = new URLSearchParams(previous)
  if (staff) next.set('staff', staff)
  else next.delete('staff')
  if (pool) next.set('pool', pool)
  else next.delete('pool')
  return next
}

const LINK_FILTERS = ['source', 'added_from', 'added_to'] as const

export function bankFiltersFromLink(params: URLSearchParams): Record<string, string> {
  const filters: Record<string, string> = {}
  for (const key of LINK_FILTERS) {
    const value = params.get(key)
    if (!value) continue
    if (key === 'source') {
      if (value === 'email') filters.source = 'Email'
      continue
    }
    const day = new Date(value + 'T12:00:00Z')
    if (/^\d{4}-\d{2}-\d{2}$/.test(value) && Number.isFinite(day.getTime()) && day.toISOString().startsWith(value)) filters[key] = value
  }
  return filters
}

export function withoutBankLinkFilters(params: URLSearchParams) {
  const next = new URLSearchParams(params)
  for (const key of LINK_FILTERS) next.delete(key)
  return next
}

export const MY_NEW_LABEL = 'My new candidates'
export const ALL_CANDIDATES_LABEL = 'All candidates'
export const SHOW_ALL_LABEL = 'Show all candidates'

export const countLine = (mineNew: boolean, total: number, onFile: number): string =>
  mineNew ? `Showing ${total} new ${total === 1 ? 'candidate' : 'candidates'} assigned to you` : `Showing ${total} of ${onFile} candidates`

export const myNewEmptyCopy = (): { title: string; description: string } => ({
  title: 'No new candidates assigned to you',
  description: 'New assignments appear here.',
})
