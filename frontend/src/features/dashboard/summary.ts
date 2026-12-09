/** Counts behind the dashboard cards, as plain functions so they can be tested. */

/** Placements for the candidates in view. */
export function mappedApplications<T extends { candidateId: string }>(candidateIds: Iterable<string>, applications: readonly T[]): T[] {
  const allowed = new Set(candidateIds)
  return applications.filter(application => allowed.has(application.candidateId))
}

/** A candidate belongs to the view when the viewer is a supervisor (optionally narrowed to one recruiter) or owns them. */
export function inView<T extends { ownerId?: string | null }>(rows: T[], viewer: { id: string; isTeam: boolean }, staff = ''): T[] {
  return rows.filter(row => viewer.isTeam ? !staff || row.ownerId === staff : row.ownerId === viewer.id)
}
