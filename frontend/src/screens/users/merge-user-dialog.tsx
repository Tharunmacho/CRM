import { useEffect, useState } from 'react'
import { AlertTriangle, GitMerge, Loader2 } from 'lucide-react'
import { api } from '@/shared/api/client'
import { useStore } from '@/shared/state/crm-store'
import type { User } from '@/shared/model/types'
import { roleLabel } from '@/shared/model/role-labels'
import { Button, Field, Input, Select } from '@/shared/ui/primitives'
import { Dialog } from '@/shared/ui/overlay'
import { mergeConfirmed, mergeDroppedLines, mergeHeadline, mergeLines, mergePath, mergeSuccessText, mergeTargets, recordsWord, type MergeResult } from '@/features/staff/merge-user-model'
import { RolePill, UserAvatar, failureText } from './user-ui'

/**
 * Merge a duplicate account into the real one: pick the account to keep, read the server's preview (a dry run) of every record that
 * moves, type the duplicate's name, then merge. The duplicate is removed and its records belong to the kept account.
 */
export function MergeUserDialog({ user, onClose, onMerged }: {
  user: User; onClose: () => void; onMerged: (message: string, userId: string) => Promise<void>
}) {
  const store = useStore()
  const targets = mergeTargets(store.users, user.id)
  const [targetId, setTargetId] = useState('')
  const [preview, setPreview] = useState<MergeResult | null>(null)
  const [previewError, setPreviewError] = useState('')
  const [typed, setTyped] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const target = targets.find(person => person.id === targetId) ?? null

  useEffect(() => {
    setPreview(null); setPreviewError(''); setError(''); setTyped('')
    if (!targetId) return undefined
    let live = true
    api.post<MergeResult>(mergePath(user.id, targetId, true))
      .then(value => { if (live) setPreview(value) })
      .catch(err => { if (live) setPreviewError(failureText(err)) })
    return () => { live = false }
  }, [user.id, targetId])

  const lines = mergeLines(preview?.moves)
  const dropped = mergeDroppedLines(preview?.dropped)
  const ready = !!preview && !!target && mergeConfirmed(typed, user.name) && !busy
  const close = () => { if (!busy) onClose() }

  const submit = async () => {
    if (!ready || !target || !preview) return
    setBusy(true); setError('')
    try {
      const result = await api.post<MergeResult>(mergePath(user.id, target.id, false))
      // The success line takes the server's own count; the preview fills in a name the reply left out.
      await onMerged(mergeSuccessText({ ...preview, ...result, source: result?.source ?? preview.source, target: result?.target ?? preview.target }), user.id)
    } catch (err) { setError(failureText(err)) }
    finally { setBusy(false) }
  }

  return <Dialog open onClose={close} width="md" title={`Merge ${user.name} into another account`}
    description="Use this for a duplicate login. Every record of this account moves to the account you keep, then this account is removed."
    footer={<>
      <Button disabled={busy} variant="ghost" onClick={close}>Cancel</Button>
      <Button variant="danger" disabled={!ready} aria-busy={busy} icon={busy ? <Loader2 className="animate-spin" aria-hidden="true" /> : <GitMerge aria-hidden="true" />}
        onClick={() => void submit()}>{busy ? 'Merging…' : `Merge and remove ${user.name}`}</Button>
    </>}>
    <div className="form-stack uv-delete uv-merge">
      <div className="uv-target"><UserAvatar name={user.name} /><div><p>{user.name}</p><span>{user.email}</span></div><RolePill role={user.role} /></div>
      <Field label="Keep this account" required hint="The records move here. Its name, role, e-mail and password stay as they are.">
        <Select value={targetId} disabled={busy} onChange={(event) => setTargetId(event.target.value)}>
          <option value="">Choose the account to keep…</option>
          {targets.map(person => <option key={person.id} value={person.id}>{person.name} · {roleLabel(person.role)}</option>)}
        </Select>
      </Field>
      {targetId && !preview && !previewError && <p role="status" className="uv-note">Checking what would move…</p>}
      {previewError && <p role="alert" className="uv-error">{previewError}</p>}
      {preview && <>
        <div className="uv-delete-summary" role="status"><AlertTriangle size={16} aria-hidden="true" /><span><strong>{mergeHeadline(preview)}</strong></span></div>
        {lines.length > 0
          ? <div className="uv-merge-scroll" tabIndex={0} role="region" aria-label="Records that move">
            <table className="uv-merge-table">
              <thead><tr><th scope="col">Records</th><th scope="col">Rows</th></tr></thead>
              <tbody>{lines.map(line => <tr key={line.key}><td>{line.label}</td><td>{line.rows.toLocaleString('en-IN')}</td></tr>)}</tbody>
            </table>
          </div>
          : <p className="uv-note">This account holds no records. Merging only removes it.</p>}
        {dropped.length > 0 && <div className="uv-merge-dropped">
          <h3>Kept on {preview.target.name} instead</h3>
          <ul>{dropped.map(line => <li key={line.key}><strong>{line.label}</strong> · {recordsWord(line.rows)}{line.reason ? <span>{line.reason}</span> : null}</li>)}</ul>
        </div>}
        <div className="uv-merge-confirm">
          <Field label={`Type ${user.name} to confirm`} hint="This cannot be undone.">
            <Input value={typed} disabled={busy} autoComplete="off" spellCheck={false} onChange={(event) => setTyped(event.target.value)} placeholder={user.name} />
          </Field>
        </div>
      </>}
      {busy && <p role="status" className="uv-note">Moving the records. Keep this window open.</p>}
      {error && <p role="alert" className="uv-error">{error}</p>}
    </div>
  </Dialog>
}
