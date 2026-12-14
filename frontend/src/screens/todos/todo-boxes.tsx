import { Link } from 'react-router-dom'
import type { SectionInfo, SectionKey } from './sheet-model'
import { boxStyleOf } from './todo-box-style'
import '@/styles/todo-boxes.css'

/**
 * The tiles of the client's Daily Management Organizer. Each is ONE link (icon, a two-line title, the number) in its own colour
 * (styles/todo-boxes.css) and opens that module's sheet. The link's name is the two lines together, e.g. "Recruitment Follow-up".
 */
export function TodoBoxes({ hrefFor, sections }: { hrefFor: (box: SectionKey) => string; sections: SectionInfo[] }) {
  // Seven tiles (everybody): four above three on wide screens; eight (the MD, with Priority): four above four.
  const grid = sections.length >= 8 ? 'tb-grid tb-grid-md tb-grid-8' : sections.length === 7 ? 'tb-grid tb-grid-md' : 'tb-grid'
  return <nav className={grid} aria-label="Daily Management Organizer">
    {sections.map((section, index) => {
      const style = boxStyleOf(section.key)
      const Icon = style.icon
      return <Link key={section.key} to={hrefFor(section.key)} className="tb-box" data-box={section.key} aria-label={`${style.titleMain} ${style.titleSub}`}>
        <span className="tb-icon" aria-hidden="true"><Icon size={26} strokeWidth={1.85} /></span>
        <span className="tb-text" aria-hidden="true">
          <span className="tb-main">{style.titleMain}</span>
          <span className="tb-sub">{style.titleSub}</span>
        </span>
        <span className="tb-no" aria-hidden="true">{String(index + 1).padStart(2, '0')}</span>
      </Link>
    })}
  </nav>
}
