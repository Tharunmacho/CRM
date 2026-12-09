import { useEffect, useState } from 'react'
import { api } from '@/shared/api/client'
import type { User } from '@/shared/model/types'
import { RefreshCw } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { Panel } from '@/shared/ui/display'
import { DataTable, type Column } from '@/shared/ui/table'
import { ExcelButton } from '@/shared/ui/excel-button'
import { dataTableExcel } from '@/shared/ui/table-excel'
import { excelFileName, excelLines } from '@/shared/lib/excel-table'
import { Button, Select, Switch } from '@/shared/ui/primitives'
import { PanelHead } from './user-ui'

type Account = { kind: 'email' | 'whatsapp'; id: string; label: string; recruiterId: string | null; autoIngest: boolean; lastActivityAt: string | null; workerSeenAt: string | null; hasError: boolean }

export function useIntakeAccounts() {
  const [accounts, setAccounts] = useState<Account[]>([])
  const [loading, setLoading] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [version, setVersion] = useState(0)
  useEffect(() => {
    let active = true
    setLoading(true)
    setError('')
    api.get<Account[]>('/users/intake-accounts')
      .then(rows => { if (active) setAccounts(rows) })
      .catch(() => { if (active) setError('Could not load connected accounts.') })
      .finally(() => { if (active) setLoading(false) })
    return () => { active = false }
  }, [version])
  async function update(account: Account, change: Partial<Pick<Account, 'recruiterId' | 'autoIngest'>>) {
    setBusy(true)
    setError('')
    try {
      const saved = await api.patch<Pick<Account, 'recruiterId' | 'autoIngest'>>('/users/intake-accounts/' + account.kind + '/' + encodeURIComponent(account.id), change)
      setAccounts(rows => rows.map(row => row.kind === account.kind && row.id === account.id ? { ...row, ...saved } : row))
    } catch { setError('Could not save this account setting. Refresh and try again.') }
    finally { setBusy(false) }
  }
  return { accounts, loading, busy, error, update, refresh: () => setVersion(v => v + 1) }
}

/** "28 Nov, 19:05" in the agency's time zone, so everyone reads the same moment (a broken zone name falls back to the browser's). */
function moment(at: string | null, zone: string): string {
  const when = at ? new Date(at) : null
  if (!when || Number.isNaN(when.getTime())) return ''
  const write = (timeZone?: string) => `${when.toLocaleDateString('en-GB', { day: '2-digit', month: 'short', timeZone })}, ${when.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone })}`
  try { return write(zone || undefined) } catch { return write() }
}

/**
 * Every connected inbox and WhatsApp number as one row of the same table the team directory uses: the channel, the address or number, when it last
 * brought something in, when its worker last reported, which recruiter receives what arrives (the default rotation when none), and the on/off switch.
 * The switch's name is read by screen readers only; the words "On" / "Off" beside it are what everyone else sees.
 */
export function ConnectedIntakeAccounts({ users, intake }: { users: User[]; intake: ReturnType<typeof useIntakeAccounts> }) {
  const { accounts, loading, busy, error, update, refresh } = intake
  const store = useStore()
  const zone = store.settings.timezone || store.agencyTimezone || 'Asia/Kolkata'
  const columns: Column<Account>[] = [
    { key: 'channel', header: 'Channel', width: '12%', exportValue: account => account.kind === 'email' ? 'Email' : 'WhatsApp', render: account => <span className={'uv-channel is-' + account.kind}>{account.kind === 'email' ? 'Email' : 'WhatsApp'}</span> },
    {
      key: 'account', header: 'Account', width: '25%', align: 'text',
      exportValue: account => excelLines(account.label, account.hasError && 'Connection error reported'),
      render: account => <span className="uv-intake-account" title={account.label}>
        <span>{account.label}</span>
        {account.hasError && <strong className="uv-intake-error">Connection error reported</strong>}
      </span>,
    },
    {
      key: 'activity', header: 'Last activity', width: '15%', exportValue: account => moment(account.lastActivityAt, zone) || 'None yet',
      render: account => moment(account.lastActivityAt, zone)
        ? <time dateTime={account.lastActivityAt ?? undefined} title={account.kind === 'email' ? 'Last sync' : 'Last message'}>{moment(account.lastActivityAt, zone)}</time>
        : <span className="uv-none" title={account.kind === 'email' ? 'No sync recorded' : 'No message recorded'}>None yet</span>,
    },
    {
      key: 'worker', header: 'Worker last seen', width: '15%', exportValue: account => moment(account.workerSeenAt, zone) || 'Never reported',
      render: account => moment(account.workerSeenAt, zone)
        ? <time dateTime={account.workerSeenAt ?? undefined}>{moment(account.workerSeenAt, zone)}</time>
        : <span className="uv-none">Never reported</span>,
    },
    {
      key: 'recruiter', header: 'Assigned recruiter', width: '21%',
      exportValue: account => (account.recruiterId && users.find(u => u.id === account.recruiterId)?.name) || 'Default assignment',
      render: account => <Select aria-label={'Recruiter for ' + account.label} disabled={busy || loading} value={account.recruiterId || ''} onChange={e => update(account, { recruiterId: e.target.value || null })}>
        <option value="">Default assignment</option>
        {users.filter(u => (u.active && u.role === 'staff') || u.id === account.recruiterId).map(u =>
          <option key={u.id} value={u.id} disabled={!u.active || u.role !== 'staff'}>{u.name}{(!u.active || u.role !== 'staff') && ' (unavailable)'}</option>)}
      </Select>,
    },
    {
      key: 'auto', header: 'Auto-ingest', width: '12%', exportValue: account => account.autoIngest ? 'On' : 'Off',
      render: account => <span className={'uv-intake-switch' + (account.autoIngest ? ' is-on' : '')}>
        <Switch compact label={'Automatic intake for ' + account.label} checked={account.autoIngest} disabled={busy || loading} onChange={value => update(account, { autoIngest: value })} />
        <span>{account.autoIngest ? 'On' : 'Off'}</span>
      </span>,
    },
  ]
  return <Panel flush className="uv-panel uv-intake tb-blue ops-fit" aria-label="Intake automation">
    <PanelHead title="WhatsApp and email automation"
      actions={<>
        <ExcelButton size="sm" disabled={loading || !accounts.length} table={() => dataTableExcel(excelFileName('Connected accounts'), columns, accounts)} />
        <Button size="sm" icon={<RefreshCw className="h-3.5 w-3.5" />} disabled={loading || busy} onClick={refresh}>Refresh status</Button>
      </>} />
    {error && <p role="alert" className="uv-error uv-banner">{error}</p>}
    <DataTable compact plain stackBelow={1280} pageSize={50} rows={accounts} loading={loading} columns={columns.map(column => ({ align: 'center' as const, ...column }))}
      rowKey={account => account.kind + account.id}
      empty={<p className="uv-intake-empty">{error ? 'The connected accounts could not be loaded.' : 'No connected accounts yet.'}</p>} />
  </Panel>
}
