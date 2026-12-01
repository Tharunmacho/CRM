import { useCallback, useEffect, useState } from 'react'
import { useSearchParams } from 'react-router-dom'
import { PageHeader } from '@/shared/ui/display'
import { useStore } from '@/shared/state/crm-store'
import { useAgencyToday } from '@/features/daily-report/use-agency-today'
import { SECTIONS, parseShow, type ShowFilter } from './sheet-model'
import { TodoBoxes } from './todo-boxes'
import { TodoImportDialog } from './todo-import'
import { TodoReport } from './todo-report'
import { TodoSheetView } from './todo-sheet-view'
import { TodoToolbar, useTeam } from './todo-toolbar'
import '@/styles/job-requirement-form.css'
import '@/styles/todo-sheet.css'

const FALLBACK_ZONE = 'Asia/Kolkata'
const DAY = /^\d{4}-\d{2}-\d{2}$/

/**
 * To Do: the client's Daily Management Organizer. /todo shows six boxes (just their titles); a box opens that module's Excel-like sheet at
 * /todo?box=<key>. The day, the employee (management only) and the report (/todo?view=report) are in the address too, so every state can be
 * linked to and the browser's back and forward buttons walk through them.
 */
export default function TodoPage() {
  const store = useStore()
  const timeZone = store.agencyTimezone || FALLBACK_ZONE
  const today = useAgencyToday(timeZone)
  const management = store.can('all_reports') // Admin and MD open anybody's boxes and the report; everybody else has their own
  const [params, setParams] = useSearchParams()
  const [importing, setImporting] = useState(false)
  const [imports, setImports] = useState(0)

  const box = SECTIONS.find(section => section.key === params.get('box'))?.key ?? null
  const reporting = management && params.get('view') === 'report'
  const day = params.get('date')
  const date = day && DAY.test(day) ? day : today
  const person = management ? params.get('person') ?? '' : ''
  const show = parseShow(params.get('show'))
  const team = useTeam(management, date)
  const ownerName = person ? team.find(item => item.id === person)?.name ?? 'the employee' : store.me.name

  const go = useCallback((patch: Record<string, string | null>, replace = false) => {
    setParams(previous => {
      const next = new URLSearchParams(previous)
      for (const [name, value] of Object.entries(patch)) { if (value) next.set(name, value); else next.delete(name) }
      return next
    }, { replace })
  }, [setParams])
  const back = useCallback(() => go({ box: null, view: null }), [go])

  useEffect(() => {
    const info = SECTIONS.find(section => section.key === box)
    document.title = reporting ? 'To Do report' : info ? `To Do: ${info.label}` : 'To Do'
  }, [box, reporting])

  // Esc returns to the six boxes, unless it is closing something (a dialog, a menu, a list) or the person is typing in a cell.
  useEffect(() => {
    if (!box && !reporting) return undefined
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return
      if (document.querySelector('[role="dialog"], [role="alertdialog"], [role="listbox"], [role="menu"], .td-card [aria-expanded="true"]')) return
      const active = document.activeElement
      if (active instanceof HTMLElement && active.hasAttribute('data-own-escape')) return // a field that handles Esc itself (renaming a column heading)
      if (active instanceof HTMLElement && ['TEXTAREA', 'INPUT'].includes(active.tagName)) { active.blur(); return }
      back()
    }
    document.addEventListener('keydown', onKey, true)
    return () => document.removeEventListener('keydown', onKey, true)
  }, [back, box, reporting])

  const hrefFor = (key: string) => {
    const next = new URLSearchParams(params)
    next.set('box', key)
    next.delete('view')
    return `?${next.toString()}`
  }
  const bar = (withStatus: boolean) => <TodoToolbar date={date} today={today} onDate={value => go({ date: value && value !== today ? value : null }, true)}
    team={team} {...(withStatus ? { show, onShow: (value: ShowFilter) => go({ show: value === 'all' ? null : value }, true) } : {})} person={person} onPerson={id => go({ person: id || null }, true)} onImport={() => setImporting(true)}
    onReport={management ? () => go({ view: 'report', box: null }) : undefined} />

  return (
    <div className="todo-screen td">
      <PageHeader title="To Do" />
      <div className="td-card">
        {reporting ? <TodoReport onBack={back} show={show} onShow={value => go({ show: value === 'all' ? null : value }, true)} />
          : box ? <TodoSheetView key={`${date}|${person}|${imports}`} box={box} show={show} date={date} person={person} timeZone={timeZone} toolbar={bar(true)}
            onBox={key => go({ box: key })} onBack={back} />
          : <section className="td-landing" aria-label="Daily Management Organizer">
            <h2>Daily Management Organizer</h2>
            {bar(false)}
            <TodoBoxes hrefFor={hrefFor} />
          </section>}
      </div>
      {importing && <TodoImportDialog date={date} userId={person || undefined} personName={ownerName} onClose={() => setImporting(false)}
        onImported={() => setImports(count => count + 1)} />}
    </div>
  )
}
