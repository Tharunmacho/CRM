/**
 * How a client reads in a dropdown or a read-only summary: the client's own (company) name first, the contact person after it,
 * "Gulf Builders LLC · Khalid Rahman". Pure functions (no React, no imports) so the format is unit tested and the same everywhere.
 *
 * The CRM's "client" record is the contact person; the name people recognise is the company it owns. Showing only the person
 * made two clients with the same contact (or two contacts of one company) hard to tell apart, so the name comes first.
 */

export interface ClientLabelParts {
  /** The client's own name (its company). */
  company?: string | null
  /** The contact person. */
  contact?: string | null
}

/** Trimmed, inner whitespace collapsed; null and undefined become ''. */
const clean = (value: string | null | undefined) => (typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : '')

export const CLIENT_LABEL_SEPARATOR = ' · '

/**
 * "Client name · Contact person". One of them missing: the other alone. Both missing: ''. The same text in both slots is shown once.
 * Two clients with the same name stay apart by their contacts.
 */
export function clientOptionLabel(client: ClientLabelParts | null | undefined): string {
  const company = clean(client?.company)
  const contact = clean(client?.contact)
  if (!company) return contact
  if (!contact || contact.toLowerCase() === company.toLowerCase()) return company
  return `${company}${CLIENT_LABEL_SEPARATOR}${contact}`
}

/** The client of an application's assignment block (`name` is the contact person, `companyName` the company). */
export function assignmentClientLabel(client: { name?: string | null; companyName?: string | null } | null | undefined): string {
  return clientOptionLabel({ company: client?.companyName, contact: client?.name })
}

/** The companies of one client as one name: the first, with "+N" for the others ("Gulf Builders +1"); '' when it has none. */
export function companiesSummary(names: readonly (string | null | undefined)[]): string {
  const list = names.map(clean).filter(Boolean)
  return list.length > 1 ? `${list[0]} +${list.length - 1}` : (list[0] ?? '')
}

/** A client record (the contact person) with the names of the companies it owns, as one label. */
export function clientLabelWithCompanies(
  client: { id: string; name?: string | null },
  companies: readonly { clientId: string; name?: string | null }[],
): string {
  return clientOptionLabel({ company: companiesSummary(companies.filter((company) => company.clientId === client.id).map((company) => company.name)), contact: client.name })
}
