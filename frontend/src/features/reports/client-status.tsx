import { useMemo, useState } from 'react'
import { AlertCircle, ClipboardCheck, FileSignature, FileText, IdCard, RefreshCw, Stamp, UserCheck } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { isAdminLevel } from '@/shared/model/role-labels'
import { Button, Input, SearchInput, Select } from '@/shared/ui/primitives'
import { EmptyState } from '@/shared/ui/display'
import { SummaryCards } from '@/shared/ui/workspace'
import { DataTable, useTableView, type Column } from '@/shared/ui/table'
import { ExcelButton } from '@/shared/ui/excel-button'
import { dataTableExcel } from '@/shared/ui/table-excel'
import { excelFileName } from '@/shared/lib/excel-table'
import { STAGES } from '@/shared/workflow/stages'
import { useReportData } from './report-api'
import {
  CLIENT_STATUS_CARDS, CLIENT_STATUS_COLUMNS, EMPTY_CLIENT_STATUS_FILTERS, cellText, clientStatusPath, countRows, ordersFor, rowsForCard,
  searchRows, toggleCard, type CardKey, type ClientStatusFilters, type ClientStatusResult, type ClientStatusRow,
} from './client-status-model'
import '@/styles/report-mgmt-tabs.css'
import '@/styles/client-status.css'

const TOPICS = ['applications', 'candidates', 'orders', 'companies', 'designations', 'reference_agencies', 'users', 'tasks', 'remarks'] as const
const ICONS = { selected: UserCheck, offers: FileText, signedOffers: FileSignature, passports: IdCard, visas: Stamp } as const
const NO_ROWS: ClientStatusRow[] = []
const MISSING_STATUSES = [
  { value: 'passport', label: 'Passport not received' },
  { value: 'advance', label: 'Advance amount not received' },
] as const
/** Names and positions keep their room; the short date and status columns stay as narrow as their headings. */
const WIDE = new Set<keyof ClientStatusRow>(['name', 'position'])

const COLUMNS: Column<ClientStatusRow>[] = CLIENT_STATUS_COLUMNS.map(column => ({
  key: column.key, header: column.label, sortable: true, value: (row: ClientStatusRow) => cellText(row, column.key),
  ...(WIDE.has(column.key) ? { minWidth: '11rem' } : {}),
  ...(column.key === 'name' ? { render: (row: ClientStatusRow) => <strong className="cs-name">{row.name}</strong> } : {}),
}))

/**
 * Client status: per client (and job) the candidates the client approved and where each one is with their papers, so the recruiter can tell
 * the client "how many passports and visas we have". Five count cards (Selected, Offers, Signed offers, Passports, Visas: a click keeps the
 * rows that have it, a second click clears it), Client / Job / Recruiter pickers (Recruiter for the Admin and MD only; a recruiter sees their
 * own candidates), a text search, the table in the recruiter's sheet order, and its Excel file with the same headings.
 */
export function ClientStatusReport() {
  const store = useStore()
  const admin = isAdminLevel(store.me.role)
  const [filters, setFilters] = useState<ClientStatusFilters>(EMPTY_CLIENT_STATUS_FILTERS)
  const [query, setQuery] = useState('')
  const [card, setCard] = useState<CardKey | null>(null)
  const { data, error, refresh, refreshing } = useReportData<ClientStatusResult>(clientStatusPath(filters), `${store.me.id}:${store.me.role}`, '', TOPICS)

  const all = data?.rows ?? NO_ROWS
  const searched = useMemo(() => searchRows(all, query), [all, query])
  const counts = useMemo(() => countRows(searched), [searched])
  const shown = useMemo(() => rowsForCard(searched, card), [searched, card])
  const view = useTableView(shown)
  const travelled = shown.filter(row => row.travelled).length
  const candidates = new Set(shown.map(row => row.candidateId)).size
  const orders = ordersFor(data?.orders ?? [], filters.clientId)
  const choose = (patch: Partial<ClientStatusFilters>) => setFilters(previous => ({ ...previous, ...patch }))

  const cards = CLIENT_STATUS_CARDS.map(item => ({
    label: item.key === 'selected' && filters.stage ? 'Candidates' : item.label, value: data ? counts[item.key] : '–', icon: ICONS[item.key], tone: item.key === 'selected' ? 'blue' as const : 'green' as const,
    onSelect: () => setCard(current => toggleCard(current, item.key)), active: item.key !== 'selected' && card === item.key,
    title: item.key === 'selected' ? (filters.stage ? 'Candidates in this stage' : 'Candidates the client approved') : `Show only the candidates with ${item.label.toLowerCase()}`,
  }))

  const narrowed = !!(filters.clientId || filters.orderId || filters.ownerId || filters.stage || filters.from || filters.to || filters.missing || query.trim() || card)
  const clearAll = () => { setFilters(EMPTY_CLIENT_STATUS_FILTERS); setQuery(''); setCard(null) }

  return <div className="rm cs">
    <div className="rm-cards"><SummaryCards items={cards} /></div>
    <section className="rm-panel cs-panel" aria-label="Client status" aria-busy={refreshing}>
      <div className="rm-head">
        <div><h2><ClipboardCheck size={16} aria-hidden="true" /> Client status</h2></div>
        <div className="rm-filters-end">
          <Button size="sm" icon={<RefreshCw size={14} className={refreshing ? 'rm-spin' : undefined} />} disabled={refreshing} onClick={refresh}>{refreshing ? 'Refreshing' : 'Refresh'}</Button>
          <ExcelButton size="sm" disabled={!shown.length} table={() => dataTableExcel(excelFileName('Client status'), COLUMNS, view.rows(), 'Client status')} />
        </div>
      </div>
      <div className="rm-filters cs-filters" role="group" aria-label="Client status filters">
        <label className="rm-filter">
          <span>Client</span>
          <Select compact aria-label="Client" value={filters.clientId} onChange={event => choose({ clientId: event.target.value, orderId: '' })}>
            <option value="">All clients</option>
            {(data?.clients ?? []).map(client => <option key={client.id} value={client.id}>{client.name}</option>)}
          </Select>
        </label>
        <label className="rm-filter">
          <span>Job</span>
          <Select compact aria-label="Job" value={filters.orderId} onChange={event => choose({ orderId: event.target.value })}>
            <option value="">All jobs</option>
            {orders.map(order => <option key={order.id} value={order.id}>{order.label}</option>)}
          </Select>
        </label>
        {admin && <label className="rm-filter">
          <span>Recruiter</span>
          <Select compact aria-label="Recruiter" value={filters.ownerId} onChange={event => choose({ ownerId: event.target.value })}>
            <option value="">All recruiters</option>
            {(data?.recruiters ?? []).map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
          </Select>
        </label>}
        <label className="rm-filter">
          <span>Stage</span>
          <Select compact aria-label="Stage" value={filters.stage || filters.missing || ''} onChange={event => {
            const value = event.target.value
            setCard(null)
            if (MISSING_STATUSES.some(option => option.value === value)) choose({ stage: '', missing: value })
            else choose({ stage: value, ...(value ? {} : { missing: '' }) })
          }}>
            <option value="">All stages</option>
            {STAGES.map(stage => <option key={stage.no} value={stage.no}>{stage.title}</option>)}
            {MISSING_STATUSES.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Select>
        </label>
        <label className="rm-filter">
          <span>Status</span>
          <Select compact aria-label="Status" value={filters.missing ?? ''} onChange={event => { setCard(null); choose({ missing: event.target.value }) }}>
            <option value="">All statuses</option>
            {MISSING_STATUSES.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
          </Select>
        </label>
        <label className="rm-filter">
          <span>From date</span>
          <Input type="date" aria-label="From date" max={filters.to || undefined} value={filters.from ?? ''} onChange={event => choose({ from: event.target.value })} />
        </label>
        <label className="rm-filter">
          <span>To date</span>
          <Input type="date" aria-label="To date" min={filters.from || undefined} value={filters.to ?? ''} onChange={event => choose({ to: event.target.value })} />
        </label>
        <label className="rm-filter rm-filter-wide">
          <span>Search</span>
          <SearchInput value={query} onChange={setQuery} placeholder="Name, passport, phone, agency" />
        </label>
        {narrowed && <div className="rm-filters-end"><Button size="sm" variant="ghost" onClick={clearAll}>Clear filters</Button></div>}
      </div>

      {error && <div role="alert" className="rm-alert cs-alert"><span><AlertCircle size={15} aria-hidden="true" />{error}</span><button type="button" onClick={refresh}>Try again</button></div>}
      {data && <div className="rm-foot" aria-live="polite"><span>
        {shown.length.toLocaleString()} of {all.length.toLocaleString()} {all.length === 1 ? 'placement' : 'placements'} across {candidates.toLocaleString()} {candidates === 1 ? 'candidate' : 'candidates'}
        {', '}{(shown.length - travelled).toLocaleString()} active and {travelled.toLocaleString()} travelled
      </span></div>}
      <div className="cs-table">
        <DataTable compact gridLines sticky maxHeight="72vh" pageSize={100} paginationPosition="top" loading={!data && !error} rows={shown} columns={COLUMNS}
          rowKey={row => row.applicationId} onView={view.onView} resetPageKey={`${filters.clientId}:${filters.orderId}:${filters.ownerId}:${filters.stage ?? ''}:${filters.from ?? ''}:${filters.to ?? ''}:${filters.missing ?? ''}:${query}:${card ?? ''}`}
          empty={<EmptyState icon={<UserCheck size={20} strokeWidth={1.6} />} title={narrowed ? 'No candidates match these filters' : 'No approved candidates yet'}
            description={narrowed ? 'Clear a filter to see more.' : 'Candidates the client selects at the interview appear here, with their passport, offer and visa.'}
            action={narrowed ? <Button size="sm" onClick={clearAll}>Clear filters</Button> : undefined} />} />
      </div>
    </section>
  </div>
}
