import type { Application } from '@/shared/model/types'

/**
 * The one definition of the order numbers every screen shows (dashboard, reports, client page,
 * order page, order cards). The PRD names "matched, selected, deployed" but does not define them,
 * so the lead decided:
 *  - matched  = applications that are still active on the order (not closed, not yet deployed)
 *  - selected = active applications past stage 4 "Interview result", i.e. the client picked them
 *  - deployed = applications that finished stage 12
 * Profiles count each candidate once across nonclosed placements, as in the Jobs workbook.
 * Closed history is counted separately. Backend reporting uses the same placement rules.
 */
export const SELECTED_PAST_STAGE = 4

type Counted = Pick<Application, 'status' | 'currentStage'>

export const isMatched = (application: Counted) => application.status === 'active'
export const isSelected = (application: Counted) => application.status === 'active' && application.currentStage > SELECTED_PAST_STAGE
export const isDeployed = (application: Counted) => application.status === 'deployed'

export interface OrderCounts { matched: number; selected: number; deployed: number; profiles: number; closed: number }

export function orderCounts(applications: (Counted & Pick<Application, 'candidateId'>)[]): OrderCounts {
  const candidates = new Set<string>()
  let closed = 0
  let matched = 0
  let selected = 0
  let deployed = 0
  for (const application of applications) {
    if (application.status === 'closed') {
      closed += 1
      continue
    }
    candidates.add(application.candidateId)
    if (isMatched(application)) matched += 1
    if (isSelected(application)) selected += 1
    if (isDeployed(application)) deployed += 1
  }
  return { matched, selected, deployed, profiles: candidates.size, closed }
}
