import { useState, type ReactNode } from 'react'
import { PageHeader } from '@/shared/ui/display'
import { ReportAsk } from '@/features/reports/report-ask'

/**
 * The header every tab of the Reports page shares: the title, the search bar beside it ("passport to be collected", "all client wise") and
 * the tab's own buttons. The search's answer opens in the slot right under the heading, above the tabs.
 */
export function ReportsHeader({ actions }: { tab?: string; actions?: ReactNode }) {
  const [slot, setSlot] = useState<HTMLDivElement | null>(null)
  return <>
    <PageHeader title="Reports" actions={<><ReportAsk slot={slot} />{actions}</>} />
    <div ref={setSlot} className="ra-slot" />
  </>
}
