import { useState } from 'react'
import { Factory } from 'lucide-react'
import { api } from '@/shared/api/client'
import { useStore } from '@/shared/state/crm-store'
import { Button, Field, Select } from '@/shared/ui/primitives'
import { Dialog } from '@/shared/ui/overlay'
import { useFormOptions } from '@/features/form-options/use-form-options'
import { FORM_OPTION_CATEGORIES } from '@/features/form-options/form-options-model'
import { NO_INDUSTRY, industryChoices, industryDialogTitle, industryRequest, industryResultMessage, type IndustryBulkResult } from '@/features/candidates/industry-bulk'

/** Set (or clear) the Industry / sector of the chosen candidates. Admin, MD and recruiters; the server applies the profile-edit rule
 * per candidate and marks the choice as set by a person, so the automatic sorting never overwrites it. */
export function SetIndustryDialog({ candidateIds, current, onClose, onSaved }: {
  candidateIds: string[]
  /** The sector the select starts on (a single candidate's current one); empty starts on "Choose". */
  current?: string | null
  onClose: () => void
  onSaved?: () => void
}) {
  const store = useStore()
  const { options } = useFormOptions()
  const choices = industryChoices(options[FORM_OPTION_CATEGORIES.industry])
  const [choice, setChoice] = useState(() => (current && choices.some(([value]) => value === current) ? current : ''))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const ids = [...new Set(candidateIds)]
  const blocked = busy || !choice || !ids.length
  const save = async () => {
    if (blocked) return
    setBusy(true); setError('')
    try {
      const body = industryRequest(ids, choice)
      const result = await api.post<IndustryBulkResult>('/candidates/industry-sector', body)
      const label = body.sector ? choices.find(([value]) => value === body.sector)?.[1] ?? body.sector : null
      const message = industryResultMessage(result, label)
      store.notify(message.text, message.tone)
      onSaved?.()
      onClose()
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'The industry could not be saved.')
    } finally { setBusy(false) }
  }
  return <Dialog open width="sm" onClose={() => { if (!busy) onClose() }} title={industryDialogTitle(ids.length)}
    footer={<><Button variant="ghost" disabled={busy} onClick={onClose}>Cancel</Button><Button variant="primary" icon={<Factory className="h-4 w-4" />} disabled={blocked} onClick={() => void save()}>{busy ? 'Saving…' : 'Apply'}</Button></>}>
    <div className="ui-form-stack">
      <Field label="Industry / sector" required>
        <Select value={choice} disabled={busy} onChange={event => setChoice(event.target.value)} aria-label="Industry / sector">
          <option value="">Choose an industry</option>
          {choices.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
          <option value={NO_INDUSTRY}>No industry</option>
        </Select>
      </Field>
      {error && <p role="alert" className="text-sm text-stamp-700">{error}</p>}
    </div>
  </Dialog>
}
