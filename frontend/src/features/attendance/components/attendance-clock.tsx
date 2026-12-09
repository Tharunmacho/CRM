import { useEffect, useState } from 'react'
import { Clock3, LogIn, LogOut } from 'lucide-react'
import { Badge } from '@/shared/ui/display'
import { Button } from '@/shared/ui/primitives'
import { useStore } from '@/shared/state/crm-store'
import { browserTimeZone } from '@/shared/lib/task-time'
import { useAttendance } from '../attendance-context'
import { stamp } from '../format'
import { durationLabel, type PresenceStatus } from '../model'
import '../attendance-clock.css'

/** CRM use in words, as the badge and the Excel file say it. */
export const presenceLabel = (status: PresenceStatus) => status === 'online' ? 'Online in CRM' : status === 'idle' ? 'Idle in CRM' : 'Away or offline'

export function PresenceBadge({ status }: { status: PresenceStatus }) {
  return <Badge dot tone={status === 'online' ? 'green' : status === 'idle' ? 'amber' : 'neutral'}>{presenceLabel(status)}</Badge>
}

/**
 * The attendance clock: the "Your attendance today" card on the attendance page, with the check in /
 * check out button and, when the workday length is known, how much of it has been covered. (The top-bar
 * chip that used to link here was removed; the page itself is unchanged.)
 */
export function AttendanceClock({ targetMinutes }: { targetMinutes?: number }) {
  const { me, agencyTimezone } = useStore()
  const { own, loading, error, presenceError, busy, pendingKind, refreshedAt, refresh, clock } = useAttendance()
  const [now, setNow] = useState(performance.now())
  useEffect(() => { const interval = setInterval(() => setNow(performance.now()), 15_000); return () => clearInterval(interval) }, [])
  const zone = agencyTimezone || browserTimeZone()
  const checkedIn = own?.attendance.status === 'checked_in'
  // A suspended/background page cannot keep presenting an unverified clock indefinitely.
  const seconds = (own?.attendance.totalSeconds ?? 0) + (checkedIn && refreshedAt && !error ? Math.min(30, Math.max(0, (now - refreshedAt) / 1000)) : 0)
  const action = pendingKind ?? (checkedIn ? 'check-out' : 'check-in')
  const label = (pendingKind && !busy ? 'Retry ' : '') + (action === 'check-out' ? 'Check out' : 'Check in')

  if (me.role === 'admin') return null

  const percent = targetMinutes && targetMinutes > 0 ? Math.min(100, Math.round((seconds / 60 / targetMinutes) * 100)) : null
  return <section className="att-clock" aria-label="Your attendance today" data-state={checkedIn ? 'in' : 'out'}>
    <div className="att-clock-who">
      <span className="att-clock-icon" aria-hidden="true"><Clock3 size={20} /></span>
      <div>
        <p className="att-clock-label">Your attendance today</p>
        <div className="att-clock-time"><strong>{loading ? 'Loading…' : durationLabel(seconds)}</strong>{own && <Badge dot tone={checkedIn ? 'green' : 'neutral'}>{checkedIn ? 'Checked in' : 'Checked out'}</Badge>}{me.role === 'staff' && own && !presenceError && <PresenceBadge status={own.presence.status} />}</div>
      </div>
    </div>
    {percent !== null && !loading && <div className="att-clock-progress">
      <div className="att-clock-meter" role="meter" aria-label="Share of the workday covered" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><span style={{ width: `${percent}%` }} /></div>
      <small>{percent}% of the {durationLabel((targetMinutes ?? 0) * 60)} workday</small>
    </div>}
    <div className="att-clock-action">
      <Button variant={checkedIn ? 'secondary' : 'primary'} disabled={loading || busy || !own || (!!error && !pendingKind)} icon={action === 'check-out' ? <LogOut size={16} /> : <LogIn size={16} />} onClick={() => void clock()}>{busy ? 'Saving…' : label}</Button>
    </div>
    <div className="att-clock-foot">
      {own?.attendance.checkedInAt && <p>Current session started {stamp(own.attendance.checkedInAt, zone)}{agencyTimezone ? ` (${agencyTimezone})` : ''}.</p>}
      <p>Signing in starts your day and signing out ends it. If this page sends nothing for 30 minutes you are checked out at your last activity. You can also use Check in and Check out yourself.</p>
      {loading && <p role="status">Loading your attendance…</p>}
      {error && <div role="alert" className="att-clock-error"><span>{error}</span><Button size="sm" disabled={busy} onClick={() => void refresh()}>Refresh attendance</Button></div>}
      {me.role === 'staff' && presenceError && <p role="status" className="att-clock-warn">CRM use could not be updated just now. {presenceError} Your check-in and check-out are saved anyway.</p>}
    </div>
  </section>
}
