/**
 * Pure rules behind making a job. The New job dialog asks only the job title (a saved one, or a new one typed); the Job details card then
 * opens in create mode with that title, where the client (one or several) and the requirements are chosen. Nothing is saved until
 * Create job: a job cannot exist without its client. No React, so they are unit tested.
 */
import { cleanTitle, titleKey, type ClientOption, type buildJobPayload } from './job-form'
import { defaultCurrencyFor } from './country-currency'

/* ------------------------------------------------------------------ the title */

/** A saved job title for the title box, with how many clients (companies) already have a job with it. */
export interface TitleChoice { id: string; title: string; clients: number }

/**
 * The saved job titles, A to Z. Titles that differ only by case or spacing are one entry (the first saved, which is also the one a
 * typed title reuses) and their clients are counted together.
 */
export function titleChoices(designations: readonly { id: string; title: string }[], orders: readonly { designationId: string; companyId: string }[]): TitleChoice[] {
  const keyOf = new Map(designations.map((item) => [item.id, titleKey(item.title)]))
  const companies = new Map<string, Set<string>>()
  for (const order of orders) {
    const key = keyOf.get(order.designationId)
    if (!key) continue
    const set = companies.get(key) ?? new Set<string>()
    set.add(order.companyId)
    companies.set(key, set)
  }
  const seen = new Set<string>()
  const choices: TitleChoice[] = []
  for (const item of designations) {
    const key = titleKey(item.title)
    if (!key || seen.has(key)) continue
    seen.add(key)
    choices.push({ id: item.id, title: cleanTitle(item.title), clients: companies.get(key)?.size ?? 0 })
  }
  return choices.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }))
}

/** "No clients yet", "1 client", "3 clients". */
export const clientsLabel = (count: number) => count <= 0 ? 'No clients yet' : count === 1 ? '1 client' : `${count} clients`

/** The title's check, in plain English: a title is needed and can have up to 160 characters. '' when it is fine. */
export function titleProblem(typed: string): string {
  const title = cleanTitle(typed)
  if (!title) return 'Enter or choose the job title.'
  if (title.length > 160) return 'A job title can have up to 160 characters.'
  return ''
}

/** The line under the title box: whether the title is saved already (and how many clients use it) or is added with the job. */
export function titleHint(typed: string, choices: readonly TitleChoice[]): string {
  const title = cleanTitle(typed)
  if (!title || title.length > 160) return ''
  const saved = choices.find((choice) => titleKey(choice.title) === titleKey(title))
  if (!saved) return `“${title}” is a new job title. It is added when the job is created.`
  if (saved.clients === 0) return 'A saved job title. No client has a job with it yet.'
  return `A saved job title. ${saved.clients === 1 ? '1 client has' : `${saved.clients} clients have`} a job with it.`
}

/** The create-mode page for a title: /orders/new, with the client ticked when New job was started from a client's page. */
export function newJobPath(title: string, companyId?: string): string {
  const query = new URLSearchParams({ title: cleanTitle(title) })
  if (companyId) query.set('client', companyId)
  return `/orders/new?${query.toString()}`
}

/** What the create-mode page starts from, read back from its address. */
export function newJobDraft(search: string): { title: string; companyId: string } {
  const query = new URLSearchParams(search)
  return { title: cleanTitle(query.get('title')), companyId: (query.get('client') ?? '').trim() }
}

/** Every saved title that is the same job title as `typed` (case and spacing aside): old records can hold more than one. */
export function sameTitleIds(typed: string, designations: readonly { id: string; title: string }[]): Set<string> {
  const key = titleKey(typed)
  return new Set(key ? designations.filter((item) => titleKey(item.title) === key).map((item) => item.id) : [])
}

/* ------------------------------------------------------------------ the clients */

/** Open and on-hold jobs are still being worked. A filled or closed job with the same title does not stop a new one. */
export const isLiveJob = (status: string) => status === 'open' || status === 'on_hold'

/**
 * How a client shows in the Clients field: `free` to tick, `taken` when it already has an open or on-hold job with this title (it cannot
 * get a second one), `created` when this form has just made its job.
 */
export type ClientState = 'free' | 'taken' | 'created'
export interface ClientChoice { option: ClientOption; state: ClientState }

/**
 * Every client the job can be given to (the active ones, see buildClientOptions) with its state for the chosen title (`titleIds`, see
 * sameTitleIds). A title that is not saved yet has no jobs, so nothing is taken. `created` holds the companies this form already made
 * the job for.
 */
export function clientChoices(
  options: readonly ClientOption[],
  orders: readonly { companyId: string; designationId: string; status: string }[],
  titleIds: ReadonlySet<string>,
  created: ReadonlySet<string> = new Set(),
): ClientChoice[] {
  const taken = new Set(orders.filter((order) => titleIds.has(order.designationId) && isLiveJob(order.status)).map((order) => order.companyId))
  return options.map((option) => ({ option, state: created.has(option.companyId) ? 'created' : taken.has(option.companyId) ? 'taken' : 'free' }))
}

/** The ticked clients that still need their job made, in the order they were ticked (a taken or already made one is left out). */
export function pendingClients(selected: readonly string[], choices: readonly ClientChoice[]): string[] {
  const free = new Set(choices.filter((choice) => choice.state === 'free').map((choice) => choice.option.companyId))
  return selected.filter((companyId, index) => free.has(companyId) && selected.indexOf(companyId) === index)
}

/** The line under a client's name: the contact person and the country. */
export const clientSubline = (option: Pick<ClientOption, 'contact' | 'country'>) => [option.contact, option.country].filter(Boolean).join(' · ')

type CodeOf = (country: string | null | undefined) => string | null

/**
 * One client's job from the create form (`base`, the order part of newJobRequest). A place typed in the form applies to every client's
 * job; left blank, each job takes its own client's country and city, and that country's currency unless one was chosen by hand
 * (otherwise the form's).
 */
export function newJobPayload(
  base: ReturnType<typeof buildJobPayload>,
  option: Pick<ClientOption, 'companyId' | 'country' | 'city'>,
  defaults: { currencyChosen: boolean; offered: readonly string[]; codeOf: CodeOf; properCountry: (typed: string) => string },
) {
  if (base.country) return { ...base, companyId: option.companyId }
  const country = defaults.properCountry(option.country ?? '')
  const currency = defaults.currencyChosen ? base.currency : (country && defaultCurrencyFor(country, defaults.codeOf, defaults.offered)) || base.currency
  return { ...base, companyId: option.companyId, country, city: (option.city ?? '').replace(/\s+/g, ' ').trim(), currency }
}

/* ------------------------------------------------------------------ saving */

/** Runs `task` for every item, at most `limit` at a time, and reports each one in the items' order. Never throws. */
export async function settleLimited<T, R>(items: readonly T[], limit: number, task: (item: T) => Promise<R>): Promise<PromiseSettledResult<R>[]> {
  const results: PromiseSettledResult<R>[] = new Array(items.length)
  let next = 0
  const worker = async () => {
    while (next < items.length) {
      const index = next
      next += 1
      try { results[index] = { status: 'fulfilled', value: await task(items[index]) } }
      catch (reason) { results[index] = { status: 'rejected', reason } }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, limit), items.length) }, worker))
  return results
}

const nameList = (names: readonly string[]) => names.length === 1 ? names[0]
  : names.length <= 3 ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`
    : `${names.slice(0, 2).join(', ')} and ${names.length - 2} more`

/**
 * What to say when some clients' jobs could not be made: which ones, and what the person can do. Trying again only retries those; the
 * jobs already made stay as they are.
 */
export function partialMessage(created: number, failed: readonly string[]): string {
  const what = `${failed.length === 1 ? 'The job' : 'The jobs'} for ${nameList(failed)} could not be created.`
  if (created === 0) return `${what} The reason is under ${failed.length === 1 ? 'the client' : 'each client'}. Try again when it is sorted.`
  return `${created === 1 ? '1 job was' : `${created} jobs were`} created. ${what} Try again, or Cancel to keep the ${created === 1 ? 'job' : 'jobs'} already created.`
}

/** The message once the jobs exist (refreshMasterData adds a sentence when the lists could not be reloaded). */
export const createdMessage = (count: number) => count === 1 ? 'Job created' : `${count} jobs created`

/** Where the person goes once the jobs exist: one job opens on its own page; several are listed together on Jobs, lit up. */
export function afterCreate(title: string, orderIds: readonly string[]): { to: string; state?: { newJobIds: string[] } } {
  if (orderIds.length === 1) return { to: `/orders/${encodeURIComponent(orderIds[0])}` }
  return { to: `/jobs?q=${encodeURIComponent(cleanTitle(title))}`, state: { newJobIds: [...orderIds] } }
}
