/** Primary cards show Resumes (the whole Data Bank) and, for supervisors, Not assigned. Profile review is available under More filters. */
import { NOT_ASSIGNED_LABEL, togglePool, type DataBankPool, type PoolCounts } from './data-bank-pools'
import { isAdminLevel } from '@/shared/model/role-labels'

export type StatKey = 'resumes' | 'unassigned'
export type StatTone = 'blue' | 'amber'

export interface StatCard {
  key: StatKey
  label: string
  value: number
  pool: DataBankPool
  tone: StatTone
  /** Nothing to act on (a zero that is not the active filter): the card stays but reads quieter. */
  muted: boolean
  active: boolean
}

/** Admin and MD see the whole bank and its pools and hand candidates to recruiters. Staff only see their own work. */
export const isSupervisor = (role: string | null | undefined): boolean => isAdminLevel(role)

export function statCards(counts: Pick<PoolCounts, 'all' | 'unassigned'>, pool: DataBankPool, role: string | null | undefined): StatCard[] {
  const cards: StatCard[] = [
    { key: 'resumes', label: 'Resumes', value: counts.all, pool: 'all', tone: 'blue', muted: false, active: pool === 'all' },
  ]
  if (isSupervisor(role)) {
    cards.push({ key: 'unassigned', label: NOT_ASSIGNED_LABEL, value: counts.unassigned, pool: 'unassigned', tone: 'amber', muted: counts.unassigned === 0 && pool !== 'unassigned', active: pool === 'unassigned' })
  }
  return cards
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

/** Behind "More filters": the pool list (Not assigned, Profile review, Closed), the last stage and passport come first, then the text, years, date and skill filters. */
export const MORE_FILTER_SELECTS = ['pool', 'stage', 'passport'] as const

/** "Everyone" or "My candidates": staff is the person's own id, anything else means another staff member was picked in the Staff filter. */
export type ScopeValue = 'everyone' | 'mine' | 'other'
export const scopeValue = (staff: string, meId: string | null | undefined): ScopeValue => (!staff ? 'everyone' : staff === meId ? 'mine' : 'other')
export const staffForScope = (scope: string, meId: string): string => (scope === 'mine' ? meId : '')

/** The pool choices of the More filters list; Not assigned is only offered to those who can assign (or while it is the active filter). */
export function poolChoices(role: string | null | undefined, current: DataBankPool): [DataBankPool, string][] {
  const all: [DataBankPool, string][] = [['all', 'Everyone'], ['unassigned', NOT_ASSIGNED_LABEL], ['needs_review', 'Profile review'], ['not_interested', 'Closed']]
  return all.filter(([value]) => value !== 'unassigned' || isSupervisor(role) || current === 'unassigned')
}
