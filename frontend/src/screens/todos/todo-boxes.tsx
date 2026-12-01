import { Link } from 'react-router-dom'
import { CalendarDays, ClipboardList, HandCoins, MessagesSquare, UserRoundSearch, Wallet, type LucideIcon } from 'lucide-react'
import { SECTIONS, type SectionKey } from './sheet-model'

const ICONS: Record<SectionKey, LucideIcon> = {
  recruitment: UserRoundSearch,
  admin: ClipboardList,
  meetings: CalendarDays,
  interviews: MessagesSquare,
  receivables: HandCoins,
  payables: Wallet,
}

/** The six boxes of the client's Daily Management Organizer: an icon and the title, nothing else. A box opens that module's sheet. */
export function TodoBoxes({ hrefFor }: { hrefFor: (box: SectionKey) => string }) {
  return <nav className="td-boxes" aria-label="Daily Management Organizer">
    {SECTIONS.map((section, index) => {
      const Icon = ICONS[section.key]
      return <Link key={section.key} to={hrefFor(section.key)} className="td-box">
        <span className="td-box-no" aria-hidden="true">{index + 1}</span>
        <span className="td-box-icon" aria-hidden="true"><Icon size={30} strokeWidth={1.75} /></span>
        <span className="td-box-title">{section.label}</span>
      </Link>
    })}
  </nav>
}
