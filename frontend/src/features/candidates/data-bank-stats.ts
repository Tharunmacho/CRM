import { togglePool, type DataBankPool, type PoolCounts } from './data-bank-pools'
import { isAdminLevel } from '@/shared/model/role-labels'

export type StatKey = 'all' | 'declined' | 'rejected' | 'unassigned'
const poolLabels = { all: 'Resumes', declined: 'Declined', rejected: 'Rejected', unassigned: 'Unassigned' } as const
const primaryPools: StatKey[] = ['all', 'declined', 'rejected', 'unassigned']
export type StatTone = 'blue' | 'amber'

export interface StatCard {
  label: string
  value?: number
  pool: StatKey
  tone: StatTone
  /** Nothing to act on (a zero that is not the active filter): the card stays but reads quieter. */
  muted: boolean
  active: boolean
}

export const isSupervisor = (role: string | null | undefined): boolean => isAdminLevel(role)

export function statCards(counts: Partial<Pick<PoolCounts, StatKey>>, selected: DataBankPool | null): StatCard[] {
  return primaryPools.map(pool => ({
    pool, label: poolLabels[pool], value: counts[pool], tone: pool === 'all' ? 'blue' : 'amber',
    active: pool === selected, muted: pool !== 'all' && pool !== selected && counts[pool] === 0,
  }))
}

/** What pressing a card does to the pool: the Resumes card always shows everyone, the others toggle. */
export const poolAfterCardPress = (current: DataBankPool, card: Pick<StatCard, 'pool'>): DataBankPool =>
  card.pool === 'all' ? 'all' : togglePool(current, card.pool)

export type VisibleFilter = 'scope' | 'source' | 'status' | 'staff'

/**
 * The selects always on show beside the search; Staff is for the people who assign candidates. Everything else lives under More filters.
 * (There is no travel filter: a candidate who travelled is never in the Data Bank, the Travelled page lists them.)
 */
export const visibleFilters = (role: string | null | undefined): VisibleFilter[] =>
  isSupervisor(role) ? ['scope', 'source', 'status', 'staff'] : ['scope', 'source', 'status']

/** Behind "More filters": the pool list, the last stage and passport come first, then the text, years, date and skill filters. */
export const MORE_FILTER_SELECTS = ['pool', 'stage', 'passport'] as const

/** "Everyone" or "My candidates": staff is the person's own id, anything else means another staff member was picked in the Staff filter. */
export type ScopeValue = 'everyone' | 'mine' | 'other'
export const scopeValue = (staff: string, meId: string | null | undefined): ScopeValue => (!staff ? 'everyone' : staff === meId ? 'mine' : 'other')
export const staffForScope = (scope: string, meId: string): string => (scope === 'mine' ? meId : '')

export const poolChoices: [DataBankPool, string][] = [
  ['all', 'Everyone'], ['declined', poolLabels.declined], ['rejected', poolLabels.rejected], ['unassigned', poolLabels.unassigned],
  ['needs_review', 'Profile review'], ['not_interested', 'Closed'],
]
