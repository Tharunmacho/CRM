/**
 * The Jobs page's first view: one row per job title (designation) that has at least one job, with its open vacancies, its jobs and its
 * clients. Clicking a title lists that title's jobs. Pure functions (no React) so the rules are unit tested.
 *
 * Titles that differ only by case or spacing are one job title (as in the New job popup, see titleChoices): their jobs are counted together
 * under the first saved one, and that one's id is the row's id (the ?designation= of the page's address).
 */
import { cleanTitle, titleKey } from './job-form'
import { matchesTerms } from './job-search'

export interface SummaryOrder { id: string; designationId: string; companyId: string; status: string; openings: number }

export interface DesignationRow {
  /** The id the row opens with: the first saved designation with this title. */
  id: string
  /** Every saved designation id with this title (old records can hold more than one). */
  ids: string[]
  title: string
  /** Openings of the open jobs not yet filled by a deployment (an on-hold, filled or closed job has none). */
  vacancies: number
  /** Jobs with the status open. */
  openOrders: number
  /** Every job with this title, whatever its status. */
  orders: number
  /** The client (company) names, A to Z, each once. */
  clients: string[]
}

export const UNKNOWN_TITLE = 'Unknown job title'

/**
 * One row per job title that has a job, the most open vacancies first, then A to Z. `deployedOf` gives a job's deployed count (see
 * order-counts.ts), `companyName` a company's name.
 */
export function designationSummary(
  designations: readonly { id: string; title: string }[],
  orders: readonly SummaryOrder[],
  deployedOf: (orderId: string) => number,
  companyName: (companyId: string) => string | undefined,
): DesignationRow[] {
  // The first saved designation of each title stands for all of them.
  const headOf = new Map<string, { id: string; title: string }>()
  const keyOf = new Map<string, string>()
  for (const item of designations) {
    const key = titleKey(item.title)
    if (!key) continue
    keyOf.set(item.id, key)
    if (!headOf.has(key)) headOf.set(key, { id: item.id, title: cleanTitle(item.title) })
  }
  const groups = new Map<string, DesignationRow & { companies: Set<string> }>()
  for (const order of orders) {
    const key = keyOf.get(order.designationId) ?? `#${order.designationId}`
    let row = groups.get(key)
    if (!row) {
      const head = headOf.get(key)
      row = { id: head?.id ?? order.designationId, ids: [], title: head?.title ?? UNKNOWN_TITLE, vacancies: 0, openOrders: 0, orders: 0, clients: [], companies: new Set() }
      groups.set(key, row)
    }
    if (!row.ids.includes(order.designationId)) row.ids.push(order.designationId)
    row.orders += 1
    if (order.status === 'open') {
      row.openOrders += 1
      row.vacancies += Math.max(0, Math.round(order.openings || 0) - Math.max(0, deployedOf(order.id)))
    }
    row.companies.add(order.companyId)
  }
  return [...groups.values()]
    .map(({ companies, ...row }) => ({
      ...row,
      clients: [...new Set([...companies].map((id) => cleanTitle(companyName(id))).filter(Boolean))].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' })),
    }))
    .sort((a, b) => b.vacancies - a.vacancies || a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }))
}

/** The rows whose job title matches the search (every word, case and accent blind). A blank search keeps them all. */
export const filterDesignations = (rows: readonly DesignationRow[], query: string | null | undefined) => rows.filter((row) => matchesTerms([row.title], query))

/**
 * Every saved designation id that is the same job title as `id` (case and spacing aside), so a title's page lists the jobs of its
 * duplicates too. An id that is not saved stands for itself.
 */
export function sameDesignationIds(id: string, designations: readonly { id: string; title: string }[]): Set<string> {
  const own = designations.find((item) => item.id === id)
  const key = own ? titleKey(own.title) : ''
  if (!key) return new Set(id ? [id] : [])
  return new Set(designations.filter((item) => titleKey(item.title) === key).map((item) => item.id))
}

/** The clients cell: "—", "A", "A, B", or "A, B +3 more". */
export function clientsText(names: readonly string[]): string {
  if (names.length === 0) return '—'
  if (names.length <= 2) return names.join(', ')
  return `${names.slice(0, 2).join(', ')} +${names.length - 2} more`
}

/** "2 open of 5". */
export const ordersText = (open: number, total: number) => `${open} open of ${total}`
