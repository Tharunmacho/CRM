import { useEffect, useState } from 'react'
import { api } from '@/shared/api/client'
import type { User } from '@/shared/model/types'
import { Select, Switch } from '@/shared/ui/primitives'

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

export function ConnectedIntakeAccounts({ users, intake }: { users: User[]; intake: ReturnType<typeof useIntakeAccounts> }) {
  const { accounts, loading, busy, error, update, refresh } = intake
  return <section className="uv-panel uv-intake" aria-label="Intake automation">
    <header className="uv-head"><div><h2>WhatsApp and email automation</h2></div>
    <button className="uv-edit" type="button" disabled={loading || busy} onClick={refresh}>Refresh status</button></header>
    {error && <p role="alert">{error}</p>}
    {loading ? <p>Loading accounts…</p> : !error && !accounts.length && <p>No connected accounts.</p>}
    {accounts.map(account => <div key={account.kind + account.id} className="uv-intake-row">
      <span>{account.kind === 'email' ? 'Email' : 'WhatsApp'} · {account.label}{!account.autoIngest && ' · Automatic intake off'}</span>
      <div className="text-sm">
        <div>{account.kind === 'email' ? 'Last sync' : 'Last message'}: {account.lastActivityAt ? new Date(account.lastActivityAt).toLocaleString() : 'None recorded'}</div>
        <div>Worker last seen: {account.workerSeenAt ? new Date(account.workerSeenAt).toLocaleString() : 'Never reported'}</div>
        {account.hasError && <strong className="uv-intake-error">Connection error reported</strong>}
      </div>
      <label><small>Assigned recruiter</small><Select aria-label={'Recruiter for ' + account.label} disabled={busy || loading} value={account.recruiterId || ''} onChange={e => update(account, { recruiterId: e.target.value || null })}>
        <option value="">Default assignment</option>
        {users.filter(u => (u.active && u.role === 'staff') || u.id === account.recruiterId).map(u =>
          <option key={u.id} value={u.id} disabled={!u.active || u.role !== 'staff'}>{u.name}{(!u.active || u.role !== 'staff') && ' (unavailable)'}</option>)}
      </Select></label>
      <div><small>Auto-ingest</small><div className="uv-intake-switch"><Switch label={'Automatic intake for ' + account.label} checked={account.autoIngest} disabled={busy || loading} onChange={value => update(account, { autoIngest: value })} /><span>{account.autoIngest ? 'On' : 'Off'}</span></div></div>
    </div>)}
  </section>
}
