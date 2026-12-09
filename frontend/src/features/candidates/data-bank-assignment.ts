import type { Application } from '@/shared/model/types'

/** The placement that keeps a candidate out of the Data Bank: the active one, otherwise the latest deployed one (they travelled). */
export function bankApplication(applications: readonly Application[]): Application | undefined {
  return applications
    .filter(application => application.status === 'active' || application.status === 'deployed')
    .sort((left, right) => {
      const statusOrder = Number(left.status !== 'active') - Number(right.status !== 'active')
      return statusOrder || latestFirst(left, right)
    })[0]
}

/**
 * In the Data Bank: no job in progress and no flight (never mapped, or every job ended unmapped, declined, rejected or moved off),
 * the same rule as the server's Data Bank list. Only a fallback count uses it; the list and its counts come from the server.
 */
export const inDataBank = (applications: readonly Application[]): boolean => !bankApplication(applications)

/** The application form opens on the candidate's last job (a Data Bank candidate's are all closed), so its history stays one click away. */
export function bankFormApplication(applications: readonly Application[]): Application | undefined {
  return bankApplication(applications) ?? [...applications].sort(latestFirst)[0]
}

function latestFirst(left: Application, right: Application): number {
  const createdOrder = Date.parse(right.createdAt) - Date.parse(left.createdAt)
  return createdOrder || (left.id < right.id ? 1 : left.id > right.id ? -1 : 0)
}
