import { useEffect, useState } from 'react'
import { api } from '@/shared/api/client'
import type { User } from '@/shared/model/types'
import { Select, Switch } from '@/shared/ui/primitives'

type Account = { kind: 'email' | 'whatsapp'; id: string; label: string; recruiterId: string | null; autoIngest: boolean }

export function ConnectedIntakeAccounts({ users }: { users: User[] }) {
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
  return <details className="rounded-xl border bg-white p-4">
    <summary className="cursor-pointer font-semibold">Connected email and WhatsApp accounts</summary>
    <p className="my-3 text-sm">Choose who receives new candidates sent to each account.</p>
    {error && <p role="alert">{error} <button type="button" onClick={() => setVersion(v => v + 1)}>Refresh</button></p>}
    {loading ? <p>Loading accounts…</p> : !error && !accounts.length && <p>No connected accounts.</p>}
    {accounts.map(account => <div key={account.kind + account.id} className="flex flex-wrap items-center justify-between gap-3 border-t py-3">
      <span>{account.kind === 'email' ? 'Email' : 'WhatsApp'} · {account.label}{!account.autoIngest && ' · Automatic intake off'}</span>
      <Select aria-label={'Recruiter for ' + account.label} disabled={busy || loading} value={account.recruiterId || ''} onChange={e => update(account, { recruiterId: e.target.value || null })}>
        <option value="">Default assignment</option>
        {users.filter(u => (u.active && u.role === 'staff') || u.id === account.recruiterId).map(u =>
          <option key={u.id} value={u.id} disabled={!u.active || u.role !== 'staff'}>{u.name}{(!u.active || u.role !== 'staff') && ' (unavailable)'}</option>)}
      </Select>
      <Switch label="Auto-ingest" checked={account.autoIngest} disabled={busy || loading} onChange={value => update(account, { autoIngest: value })} />
    </div>)}
  </details>
}
