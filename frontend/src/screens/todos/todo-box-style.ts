import { BookUser, CalendarClock, ClipboardCheck, CreditCard, Flag, UserSearch, Video, Wallet, type LucideIcon } from 'lucide-react'
import type { SectionKey } from './sheet-model'

/**
 * What each To Do box looks like: the full title (sheet header, accessible name), the two lines the tile shows
 * (titleMain large, titleSub smaller), the icon and the colour's hue angle. The colours themselves are CSS custom properties
 * (--box, --box-soft, --box-ink, --box-line, --box-on) that styles/todo-boxes.css defines on any element carrying data-box="<key>",
 * in light and dark, so the sheet of a module can wear the same colour as its box.
 */
export interface BoxStyle {
  /** The module's full name, as the sheet shows it. */
  title: string
  /** First line of the tile, large and bold. */
  titleMain: string
  /** Second line of the tile, smaller. */
  titleSub: string
  icon: LucideIcon
  /** Hue angle (0-359) of the colour family: blue, teal, olive, violet, amber, emerald, rose, magenta. Every box its own family. */
  hue: number
}

export const BOX_STYLE: Record<SectionKey, BoxStyle> = {
  recruitment: { title: 'Recruitment Follow-up', titleMain: 'Recruitment', titleSub: 'Follow-up', icon: UserSearch, hue: 218 },
  admin: { title: 'Admin Follow-up', titleMain: 'Admin', titleSub: 'Follow-up', icon: ClipboardCheck, hue: 186 },
  passport: { title: 'Passport', titleMain: 'Passport', titleSub: 'Register', icon: BookUser, hue: 82 },
  meetings: { title: 'Meetings & Appointments', titleMain: 'Meetings', titleSub: '& Appointments', icon: CalendarClock, hue: 258 },
  interviews: { title: 'Interviews', titleMain: 'Interviews', titleSub: 'Follow-up', icon: Video, hue: 36 },
  receivables: { title: 'Receivables', titleMain: 'Receivables', titleSub: 'Collection', icon: Wallet, hue: 154 },
  payables: { title: 'Payables', titleMain: 'Payables', titleSub: 'Payments', icon: CreditCard, hue: 346 },
  priority: { title: 'Priority', titleMain: 'Priority', titleSub: 'Private', icon: Flag, hue: 314 },
}

export const boxStyleOf = (key: SectionKey): BoxStyle => BOX_STYLE[key]
