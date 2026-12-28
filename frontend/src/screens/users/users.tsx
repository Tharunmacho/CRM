import { useMemo, useState } from 'react'
import { AlertTriangle, CalendarDays, GitMerge, KeyRound, LogOut, Pencil, Plus, RefreshCw, RotateCw, ScrollText, Trash2, UserCheck, UserCog, UserX, Users } from 'lucide-react'
import { api } from '@/shared/api/client'
import { useStore } from '@/shared/state/crm-store'
import type { Role, User } from '@/shared/model/types'
import { EmptyState, PageHeader, Panel, StatusPill } from '@/shared/ui/display'
import { PageSkeleton } from '@/shared/ui/page-loading'
import { DataTable, RowMenu, useTableView, type Column } from '@/shared/ui/table'
import { ExcelButton } from '@/shared/ui/excel-button'
import { dataTableExcel } from '@/shared/ui/table-excel'
import { excelFileName } from '@/shared/lib/excel-table'
import { Button, SearchInput, Select, Switch } from '@/shared/ui/primitives'
import { Tabs } from '@/shared/ui/overlay'
import { SummaryCards } from '@/shared/ui/workspace'
import { cn } from '@/shared/lib/cn'
import { useStaffAvailability } from '@/features/staff/use-staff-availability'
import type { StaffAvailability } from '@/features/staff/availability-model'
import { useWorkspaceRead } from '@/features/staff/use-workspace-read'
import { availabilityWords } from '@/features/staff-directory/model'
import { autoAssignValue, receivesFlagText } from '@/features/candidates/assignment-labels'
import { ConnectedIntakeAccounts, useIntakeAccounts } from './connected-intake-accounts'
import { AuditHistory } from './audit-sheet'
import { SecurityDialog } from './security-dialog'
import { UserDialog } from './user-dialog'
import { DeleteUserDialog } from './delete-user-dialog'
import { canDeleteUser } from '@/features/staff/delete-user-model'
import { canMergeUser } from '@/features/staff/merge-user-model'
import { MergeUserDialog } from './merge-user-dialog'
import { PanelHead, RolePill, UserAvatar, failureText, roleLabels } from './user-ui'
import '@/styles/users-v2.css'
import '@/styles/ops-tables.css'
import '@/styles/table-theme.css'
import { compareStaffOrder } from '@/shared/model/staff-order'
import { ROLE_ORDER, isAdminLevel, roleLabel } from '@/shared/model/role-labels'

const PAGE_SIZE = 10
type SortKey = 'team' | 'name' | 'role' | 'work'
type StatusFilter = 'all' | 'active' | 'inactive' | 'in_rotation' | 'on_leave'
const isLeave = (availability?: StaffAvailability) => !!availability && ['approved_leave', 'manual_leave'].includes(availability.status)
const roleRank: Record<Role, number> = { admin: 0, manager: 1, staff: 2 }
const STATUS_TABS: { key: StatusFilter; label: string }[] = [
  { key: 'all', label: 'All' }, { key: 'active', label: 'Active' }, { key: 'inactive', label: 'Inactive' },
  { key: 'in_rotation', label: 'Getting candidates' }, { key: 'on_leave', label: 'On leave' },
]

/** User Management: the team list. (The Agency settings tab was removed; its screen is no longer linked from here.) */
export default function UsersPage() {
  return <TeamPage />
}

function TeamPage() {
  const store = useStore()
  // A person deleted a moment ago leaves the list at once; the store catches up with its own refresh.
  const intake = useIntakeAccounts()
  const [goneIds, setGoneIds] = useState<ReadonlySet<string>>(new Set())
  const people = useMemo(() => store.users.filter((u) => !goneIds.has(u.id)), [store.users, goneIds])
  const accountRead = useWorkspaceRead()
  const [editing, setEditing] = useState<{ user: User | null; deactivate?: boolean } | null>(null)
  const [security, setSecurity] = useState<{ user: User; kind: 'password' | 'logout' } | null>(null)
  const [auditFor, setAuditFor] = useState<User | null>(null)
  const [deleting, setDeleting] = useState<User | null>(null)
  const [merging, setMerging] = useState<User | null>(null)
  const [query, setQuery] = useState('')
  const [roleFilter, setRoleFilter] = useState<'all' | Role>('all')
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all')
  const [sort, setSort] = useState<SortKey>('team')
  const [pending, setPending] = useState<string | null>(null)
  const [error, setError] = useState('')
  const availability = useStaffAvailability({ revision: people.map(user => `${user.id}:${user.role}:${user.active}:${user.receivesAutoAssign}:${user.onLeave}`).join('|') })
  // New candidates are only given out automatically while the agency setting is on; until then the per-person flags are muted.
  const autoOn = autoAssignValue(store.settings) === true
  const flagText = receivesFlagText(autoOn)
  const availabilityFor = (id: string) => availability.data?.staff.find(user => user.id === id)?.availability
  const eligible = (availability.data?.staff ?? []).filter(user => user.availability.eligible)
  const onLeave = (availability.data?.staff ?? []).filter(user => user.active && isLeave(user.availability))

  const work = useMemo(() => {
    const candidates = new Map<string, number>(), tasks = new Map<string, number>()
    for (const candidate of store.candidates) if (candidate.ownerId) candidates.set(candidate.ownerId, (candidates.get(candidate.ownerId) ?? 0) + 1)
    for (const task of store.tasks) if (!task.completedAt && !task.cancelledAt) tasks.set(task.ownerId, (tasks.get(task.ownerId) ?? 0) + 1)
    return (id: string) => ({ candidates: candidates.get(id) ?? 0, tasks: tasks.get(id) ?? 0 })
  }, [store.candidates, store.tasks])

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return people.filter((u) => {
      if (needle && ![u.name, u.email, u.phone || ''].join(' ').toLowerCase().includes(needle)) return false
      if (roleFilter !== 'all' && u.role !== roleFilter) return false
      const current = availability.data?.staff.find(s => s.id === u.id)?.availability
      if (statusFilter === 'active') return u.active
      if (statusFilter === 'inactive') return !u.active
      if (statusFilter === 'in_rotation') return !!current?.eligible
      if (statusFilter === 'on_leave') return u.active && (u.onLeave || isLeave(current))
      return true
    }).sort((a, b) => {
      if (sort === 'team') return compareStaffOrder(a, b)
      if (sort === 'role') return roleRank[a.role] - roleRank[b.role] || a.name.localeCompare(b.name)
      if (sort === 'work') { const x = work(a.id), y = work(b.id); return (y.candidates + y.tasks) - (x.candidates + x.tasks) || a.name.localeCompare(b.name) }
      return a.name.localeCompare(b.name)
    })
  }, [people, query, roleFilter, statusFilter, availability.data, sort, work])
  // The Excel download takes the people as the table lists them (a heading clicked to sort counts too).
  const shown = useTableView(rows)
  const filtered = query.trim() !== '' || roleFilter !== 'all' || statusFilter !== 'all'
  const activeCount = people.filter((u) => u.active).length
  const clearFilters = () => { setQuery(''); setRoleFilter('all'); setStatusFilter('all') }

  const refreshSaved = async (message: string) => {
    try { await store.refresh(); store.notify(message) }
    catch { store.notify('Saved. Refresh the page to see the latest.', 'warn') }
    availability.refresh()
  }
  const changeFlag = async (user: User, values: Record<string, boolean>) => {
    if (pending) return
    setPending(user.id); setError('')
    try { await api.patch('/users/' + user.id, values); await refreshSaved('Saved') }
    catch (err) { setError(failureText(err)) }
    finally { setPending(null) }
  }
  const statusLine = (u: User) => {
    const current = availabilityFor(u.id)
    if (u.role !== 'staff') return { text: 'Does not get new candidates', tone: '' }
    if (!u.active) return { text: 'No access', tone: '' }
    if (current && isLeave(current)) return { text: availabilityWords(current.status, current.label), tone: 'is-leave' }
    if (!autoOn) return { text: 'Manual assignment', tone: '' }
    if (current) return { text: availabilityWords(current.status, current.label), tone: current.eligible ? 'is-ok' : isLeave(current) ? 'is-leave' : '' }
    return { text: availability.loading ? 'Checking…' : 'Unavailable', tone: '' }
  }

  const header = (actions?: boolean) => <PageHeader title="User Management" eyebrow="People & permissions"
    actions={actions ? <><Button icon={<RefreshCw className="h-4 w-4" />} onClick={() => { accountRead.refresh(); availability.refresh() }}>Refresh</Button>
      <Button variant="primary" icon={<Plus className="h-4 w-4" />} onClick={() => setEditing({ user: null })}>Add user</Button></> : undefined} />

  if (accountRead.loading) return <div className="uv"><PageSkeleton label="Loading team directory" /></div>
  if (accountRead.error) return <div className="uv">
    {header()}
    <Panel className="uv-state" >
      <div role="alert">
        <span className="uv-state-icon" aria-hidden="true"><AlertTriangle size={20} /></span>
        <h2>We could not load your team</h2>
        <p>{accountRead.error}</p>
        <Button variant="primary" onClick={accountRead.refresh}>Try again</Button>
      </div>
    </Panel>
  </div>

  const columns: Column<User>[] = [
    {
      key: 'name', header: 'Team member', width: '12%', sortable: true, align: 'text', value: (u) => u.name.toLowerCase(), exportValue: (u) => u.name,
      // The name alone, from the left. The e-mail (and "You" for your own row) are the tooltip and the screen-reader text.
      render: (u) => <span className="uv-member" title={u.email + (u.id === store.me.id ? ' (you)' : '')}>
        {u.name}<span className="sr-only">{u.id === store.me.id ? ' (you), ' : ', '}{u.email}</span>
      </span>,
    },
    { key: 'role', header: 'Role', width: '11%', sortable: true, value: (u) => roleRank[u.role], exportValue: (u) => roleLabels[u.role], render: (u) => <RolePill role={u.role} /> },
    {
      key: 'sources', header: 'Assigned intake sources', width: '20%', align: 'text',
      exportValue: (u) => {
        if (u.role !== 'staff') return 'N/A'
        const sources = intake.accounts.filter(account => account.recruiterId === u.id)
        return sources.length ? sources.map(account => `${account.kind === 'email' ? 'Email' : 'WhatsApp'}: ${account.label}`).join('\n') : intake.loading || intake.error ? '' : 'None assigned'
      },
      render: (u) => {
        if (u.role !== 'staff') return <span className="uv-none" title="Only recruiters are given intake sources">N/A</span>
        if (intake.loading) return <span className="uv-none">Loading…</span>
        const sources = intake.accounts.filter(account => account.recruiterId === u.id)
        return sources.length
          ? <ul className="uv-sources">{sources.map(account => <li key={account.kind + account.id} title={account.label}>
            <span className={'uv-channel is-' + account.kind}>{account.kind === 'email' ? 'Email' : 'WhatsApp'}</span><span>{account.label}</span>
          </li>)}</ul>
          : <span className="uv-none">{intake.error ? 'Unavailable' : 'None assigned'}</span>
      },
    },
    {
      key: 'phone', header: 'Phone', width: '10%', exportValue: (u) => u.phone,
      render: (u) => u.phone ? <div><a className="uv-phone" href={'tel:' + u.phone.replace(/\s+/g, '')} title={'Call ' + u.name}>{u.phone}</a></div> : <span className="uv-none" aria-label="Phone not set">—</span>,
    },
    {
      key: 'status', header: 'Status', width: '9%', exportValue: (u) => u.active ? 'Active' : 'Inactive',
      render: (u) => { const line = statusLine(u); return <div className="uv-status" title={u.role === 'staff' ? line.text : undefined}>
        <StatusPill status={u.active ? 'active' : 'inactive'} />
        
      </div> },
    },
    {
      key: 'assignment', header: 'New candidates', width: '15%',
      exportValue: (u) => u.role === 'staff' && u.active ? `Auto-assign: ${u.receivesAutoAssign ? 'On' : 'Off'}\nOn leave: ${u.onLeave ? 'On' : 'Off'}` : '',
      render: (u) => u.role === 'staff' && u.active ? <div className="uv-flags">
        <label className={cn(flagText.muted && 'is-muted')} title={flagText.note || undefined}><span>Auto-assign</span><Switch checked={u.receivesAutoAssign} disabled={!!pending} label={flagText.label + ': ' + u.name} compact onChange={(on) => void changeFlag(u, { receivesAutoAssign: on })} /></label>
        <label><span>On leave</span><Switch checked={u.onLeave} disabled={!!pending} label={'On leave: ' + u.name} compact onChange={(on) => void changeFlag(u, { onLeave: on })} /></label>
      </div> : <span className="uv-none" title={u.role !== 'staff' ? 'Recruiters only' : 'Account inactive'}>—</span>,
    },
    {
      key: 'work', header: 'Open work', width: '10%', sortable: true, value: (u) => work(u.id).candidates + work(u.id).tasks,
      exportValue: (u) => { const counts = work(u.id); return `${counts.candidates} ${counts.candidates === 1 ? 'candidate' : 'candidates'}\n${counts.tasks} open ${counts.tasks === 1 ? 'task' : 'tasks'}` },
      render: (u) => { const counts = work(u.id); return <div className="uv-work">
        <span><b>{counts.candidates}</b> {counts.candidates === 1 ? 'candidate' : 'candidates'}</span>
        <span><b>{counts.tasks}</b> open {counts.tasks === 1 ? 'task' : 'tasks'}</span>
      </div> },
    },
    {
      key: 'actions', header: 'Actions', actions: true,
      render: (u) => <div className="uv-actions">
        <button type="button" className="uv-edit" title={'Edit ' + u.name} aria-label={'Edit ' + u.name} onClick={() => setEditing({ user: u })}><Pencil size={14} aria-hidden="true" />Edit</button>
        <RowMenu label={'Actions for ' + u.name} items={[
          { label: 'Edit account', icon: UserCog, onSelect: () => setEditing({ user: u }) },
          { label: 'See history of changes', icon: ScrollText, onSelect: () => setAuditFor(u) },
          { label: 'Reset password', icon: KeyRound, onSelect: () => setSecurity({ user: u, kind: 'password' }) },
          { label: 'Sign out everywhere', icon: LogOut, onSelect: () => setSecurity({ user: u, kind: 'logout' }) },
          ...(u.active && u.id !== store.me.id ? [{ label: 'Deactivate account', icon: UserX, tone: 'danger' as const, onSelect: () => setEditing({ user: u, deactivate: true }) }] : []),
          ...(canDeleteUser(store.me, u) ? [{ label: 'Delete user', icon: Trash2, tone: 'danger' as const, separated: true, onSelect: () => setDeleting(u) }] : []),
          ...(canMergeUser(store.me, u, isAdminLevel) ? [{ label: 'Merge into…', icon: GitMerge, tone: 'danger' as const, separated: !canDeleteUser(store.me, u), onSelect: () => setMerging(u) }] : []),
        ]} />
      </div>,
    },
  ]

  const toggleStatus = (key: StatusFilter) => setStatusFilter((current) => current === key ? 'all' : key)
  // The file has the table's columns, with each person's e-mail after the name (the table shows it as the name's tooltip).
  const teamExcel = () => dataTableExcel(excelFileName('Team directory'), [columns[0], { key: 'email', header: 'Email', value: (u) => u.email }, ...columns.slice(1)], shown.rows())

  return <div className="uv">
    {header(true)}
    <ConnectedIntakeAccounts intake={intake} users={store.users} />
    <SummaryCards items={[
      { label: 'Team members', value: people.length, icon: Users },
      { label: 'Active accounts', value: activeCount, icon: UserCheck, tone: 'green', onSelect: () => toggleStatus('active'), active: statusFilter === 'active' },
      { label: 'Getting new candidates', value: autoOn && availability.data ? eligible.length : '—', icon: RotateCw, onSelect: () => toggleStatus('in_rotation'), active: statusFilter === 'in_rotation' },
      { label: 'On leave', value: availability.data ? onLeave.length : '—', icon: CalendarDays, tone: 'amber', onSelect: () => toggleStatus('on_leave'), active: statusFilter === 'on_leave' },
    ]} />

    {autoOn && <Panel flush className="uv-panel uv-rotation">
      <PanelHead id="uv-rotation-title" title="Candidate assignment"
        actions={<><span className="uv-chip-label"><RotateCw size={13} aria-hidden="true" />One by one</span><Button size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} disabled={availability.loading} onClick={availability.refresh}>Refresh</Button></>} />
      <div className="uv-rotation-body" role="group" aria-labelledby="uv-rotation-title">
        {availability.loading ? <p role="status" className="uv-note">Checking who is free…</p>
          : availability.error ? <p role="alert" className="uv-error">{availability.error}</p>
          : <>
            <div className="uv-rotation-group">
              <h3>Getting new candidates</h3>
              {eligible.length ? <div className="uv-rotation-list">{eligible.map((u) => <span key={u.id} className="uv-rotation-chip" title={u.name + ' · ' + work(u.id).candidates + ' candidates'}><UserAvatar name={u.name} size="sm" /><span>{u.name}</span><small>{work(u.id).candidates}</small></span>)}</div>
                : <p role="status" className="uv-warn">No recruiters can be given new candidates automatically right now. Check leave and the switches in the table.</p>}
            </div>
            {onLeave.length > 0 && <div className="uv-rotation-group">
              <h3>Paused</h3>
              <div className="uv-rotation-list">{onLeave.map((u) => <span key={u.id} className="uv-rotation-chip is-paused" title={u.name + ' · ' + availabilityWords(u.availability.status, u.availability.label)}><UserAvatar name={u.name} size="sm" muted /><span>{u.name}</span><small>{availabilityWords(u.availability.status, u.availability.label)}</small></span>)}</div>
            </div>}
          </>}
      </div>
    </Panel>}

    {error && <p role="alert" className="uv-error uv-banner">{error}</p>}

    <Panel flush className="uv-panel uv-directory tb-blue ops-fit ops-users">
      <PanelHead id="uv-directory-title" title="Team directory" description={filtered ? `${rows.length} of ${people.length} accounts` : `${people.length} accounts`}
        actions={rows.length > 0 ? <ExcelButton size="sm" table={teamExcel} /> : undefined} />
      <Tabs tabs={STATUS_TABS} active={statusFilter} onChange={(key) => setStatusFilter(key as StatusFilter)} />
      <div className={cn('uv-toolbar', filtered && 'has-clear')}>
        <SearchInput value={query} onChange={setQuery} placeholder="Search name, email or phone" />
        <Select aria-label="Filter by role" value={roleFilter} onChange={(e) => setRoleFilter(e.target.value as 'all' | Role)}><option value="all">All roles</option>{ROLE_ORDER.map((value) => <option key={value} value={value}>{roleLabel(value)}</option>)}</Select>
        <div className="uv-sort-narrow"><Select aria-label="Sort team members" value={sort} onChange={(e) => setSort(e.target.value as SortKey)}><option value="team">Sort: Team order</option><option value="name">Sort: Name</option><option value="role">Sort: Role</option><option value="work">Sort: Open work</option></Select></div>
        {filtered && <Button variant="ghost" onClick={clearFilters}>Clear filters</Button>}
      </div>
      <DataTable compact plain pageSize={PAGE_SIZE} rows={rows} columns={columns.map(column => ({ align: 'center' as const, ...column }))} rowKey={(u) => u.id} onView={shown.onView}
        resetPageKey={`${query}|${roleFilter}|${statusFilter}`} rowClassName={(u) => cn(!u.active && 'uv-row-off')}
        empty={<EmptyState title="No team members match" description="Try a different name, email or filter."
          action={filtered ? <Button onClick={clearFilters}>Clear filters</Button> : undefined} />} />
    </Panel>
    {editing && <UserDialog key={(editing.user?.id || 'new') + Boolean(editing.deactivate)} user={editing.user} deactivate={editing.deactivate}
      onClose={() => setEditing(null)} onSaved={refreshSaved} />}
    {security && <SecurityDialog key={security.user.id + security.kind} {...security} onClose={() => setSecurity(null)} />}
    {auditFor && <AuditHistory key={auditFor.id} user={auditFor} onClose={() => setAuditFor(null)} />}
    {deleting && <DeleteUserDialog key={deleting.id} user={deleting} onClose={() => setDeleting(null)}
      onDeleted={async (message, userId) => { setGoneIds((current) => new Set(current).add(userId)); setDeleting(null); await refreshSaved(message) }}
      onDeactivateInstead={() => { const person = deleting; setDeleting(null); setEditing({ user: person, deactivate: true }) }} />}
    {merging && <MergeUserDialog key={merging.id} user={merging} onClose={() => setMerging(null)}
      onMerged={async (message, userId) => { setGoneIds((current) => new Set(current).add(userId)); setMerging(null); await refreshSaved(message) }} />}
  </div>
}
