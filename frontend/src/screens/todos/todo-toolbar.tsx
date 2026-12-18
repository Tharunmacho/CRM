import { useEffect, useState } from 'react'
import { AlertCircle, ChartColumn, ChevronDown, ChevronLeft, ChevronRight, FileSpreadsheet, Loader2, Upload } from 'lucide-react'
import { downloadApiFile } from '@/shared/api/download'
import { useStore } from '@/shared/state/crm-store'
import { DatePicker } from '@/shared/ui/date-picker'
import { Dropdown, MenuItem } from '@/shared/ui/overlay'
import { Button, Select } from '@/shared/ui/primitives'
import { todoPickerOptions } from './todo-picker'
import { sheetApi, type ReportPerson } from './sheet-api'
import { SHOWS, shiftDay, type ShowFilter } from './sheet-model'

interface Props {
  date: string
  today: string
  onDate: (day: string | null) => void
  /** Whose day is open ('' = the signed-in person). */
  person: string
  onPerson: (id: string) => void
  onImport: () => void
  /** Only Admin and MD get the report (and the employee picker). */
  onReport?: () => void
  /** The one status filter (a box's sheet only; the landing has none): all, Pending only or Completed only. */
  show?: ShowFilter
  onShow?: (show: ShowFilter) => void
  /** Every employee (management only; empty for everybody else). */
  team: ReportPerson[]
  priority: boolean
  passport?: boolean
}

/** Every employee of the agency, for the picker (management only). */
export function useTeam(enabled: boolean, date: string) {
  const [team, setTeam] = useState<ReportPerson[]>([])
  useEffect(() => {
    if (!enabled) return undefined
    const controller = new AbortController()
    sheetApi.report(date, date, 'all', false, controller.signal).then(report => setTeam(report.summary.byEmployee)).catch(() => undefined)
    return () => controller.abort()
  }, [date, enabled])
  return team
}

/** The one-line toolbar of the To Do: previous day, date, next day, Today; for management the employee picker; the Excel menu and the Report button. */
export function TodoToolbar({ date, today, onDate, person, onPerson, onImport, onReport, team, priority, passport, show, onShow }: Props) {
  const store = useStore()
  const management = store.can('all_reports')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const options = todoPickerOptions(team.length ? team : [store.me])
  const who = person || store.me.id

  async function download() {
    setBusy(true)
    setError('')
    try {
      const path = passport ? '/todo-sheet/passport/export?' + new URLSearchParams({ date, userId: who }) : sheetApi.sheetsPath(date, date, who, priority)
      await downloadApiFile(path, passport ? 'PASSPORT.xlsx' : `${priority ? 'priority' : 'daily-organizer-sheets'}-${date}.xlsx`)
    }
    catch (failure) { setError(failure instanceof Error ? failure.message : 'The file could not be created.') }
    finally { setBusy(false) }
  }

  return <>
    <div className="td-toolbar" role="toolbar" aria-label="Date, employee and status">
      <div className="td-filterbar">
        <div className="td-field td-field-date" role="group" aria-label="Choose the day">
          <span className="td-field-label">Date</span>
          <div className="td-daynav">
            <button type="button" aria-label="Previous day" onClick={() => onDate(shiftDay(date, -1))}><ChevronLeft size={16} aria-hidden="true" /></button>
            <DatePicker compact aria-label="Date" value={date} onChange={value => value && onDate(value)} />
            <button type="button" aria-label="Next day" onClick={() => onDate(shiftDay(date, 1))}><ChevronRight size={16} aria-hidden="true" /></button>
            <button type="button" className="td-today" onClick={() => onDate(null)} disabled={date === today}>Today</button>
          </div>
        </div>
        {management && !priority && <label className="td-field"><span className="td-field-label">Employee</span>
          <Select compact aria-label="Employee" value={options.some(item => item.id === who) ? who : ''} onChange={event => onPerson(event.target.value === store.me.id ? '' : event.target.value)}>
            {!options.some(item => item.id === who) && <option value="" disabled>Select employee</option>}
            {options.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </Select>
        </label>}
        {show && onShow && <label className="td-field"><span className="td-field-label">Status</span>
          <Select compact aria-label="Status" value={show} onChange={event => onShow(event.target.value as ShowFilter)}>
            {SHOWS.map(item => <option key={item.key} value={item.key}>{item.label}</option>)}
          </Select>
        </label>}
      </div>
      <div className="td-toolbar-end">
        <Dropdown label="Excel" width="w-64" trigger={({ open, toggle }) =>
          <Button size="sm" onClick={toggle} aria-haspopup="menu" aria-expanded={open}>
            {busy ? <Loader2 size={15} className="animate-spin" aria-hidden="true" /> : <FileSpreadsheet size={15} aria-hidden="true" />}Excel<ChevronDown size={14} aria-hidden="true" />
          </Button>}>
          {close => <>
            <MenuItem icon={<Upload size={16} aria-hidden="true" />} onClick={() => { close(); onImport() }}>Import from Excel</MenuItem>
            <MenuItem icon={<FileSpreadsheet size={16} aria-hidden="true" />} onClick={() => { close(); void download() }}>Download Excel</MenuItem>
          </>}
        </Dropdown>
        {onReport && <Button size="sm" icon={<ChartColumn />} onClick={onReport}>Report</Button>}
      </div>
    </div>
    {error && <p className="td-alert" role="alert"><AlertCircle size={16} aria-hidden="true" />{error}</p>}
  </>
}
