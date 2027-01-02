import { Check, ChevronRight, ReceiptText, Route } from 'lucide-react'
import { cn } from '@/shared/lib/cn'
import { TOTAL_STAGES } from '@/shared/workflow/stages'
import { Select } from '@/shared/ui/primitives'
import { STAGE_NAMES } from '../form-model'
import { stageRows } from '../process-stages'
import { prescreenRows, type PrescreenState } from '../prescreening'
import type { ApplicationFormData } from '../types'

type StageForm = Pick<ApplicationFormData, 'tracking' | 'application' | 'documents' | 'deployment'>
type StageProps = { form: StageForm; canOpen: boolean; onOpen: (stage: number) => void }

/** The tile after the 13 stages, for the admin and the MD only: the candidate's invoice (typed in, generated automatically). */
export const INVOICE_STAGE = TOTAL_STAGES + 1
export const invoiceDone = (form: Pick<ApplicationFormData, 'tracking'>) =>
  form.tracking.rows.some(row => row.key === 'invoice_generated' && row.status === 'completed')

/** The sixth assignment field, directly beside Recruiter. Opening it never moves a stage. */
export function StageControl({ form, canOpen, onOpen }: StageProps) {
  const application = form.application
  const current = form.tracking.summary.currentStage || application?.currentStage || 1
  const deployed = application?.status === 'deployed'
  const closed = application && !['active', '', 'deployed'].includes(application.status)
  // A job the candidate was only moved off (unmapped, or swapped for another job) is not a rejection or a decline: say what happened.
  const movedOff = closed && ['unmapped', 'changed_job'].includes(application?.closureReason ?? '')
  const label = !application ? 'Prescreening (no job needed)' : deployed ? 'Travelled' : movedOff ? 'Removed from this job' : closed ? 'Application closed' : STAGE_NAMES[current] || `Stage ${current}`
  return (
    <div className="af-assign-field af-stage-field" data-assign="stage">
      <div className="af-assign-label"><label htmlFor="af-assign-stage">Current stage</label><span className="af-stage-manual">Manual</span></div>
      <button id="af-assign-stage" type="button" className={cn('af-stage-control', deployed && 'is-deployed')}
        disabled={!application || !canOpen} onClick={() => onOpen(current)} aria-label={`${label}. Manage recruitment stages`}>
        <span className="af-stage-control-icon" aria-hidden="true">{deployed ? <Check /> : <Route />}</span>
        <span className="af-stage-control-name">{label}</span>
        {application && <small>{current}/{TOTAL_STAGES}</small>}<ChevronRight aria-hidden="true" />
      </button>
    </div>
  )
}

/** Selecting any stage replaces its feedback card in place. */
export function RecruitmentStages({ form, canOpen, onOpen, selectedStage, prescreenOpen = false, prescreenState = 'not_started', showInvoice = false }: StageProps & { selectedStage: number | null; prescreenOpen?: boolean; prescreenState?: PrescreenState; showInvoice?: boolean }) {
  // With no job Prescreening (stage 1) is the open stage; stages 2-13 stay locked (a client and a job are required from stage 2).
  const rows = prescreenRows(stageRows(form, canOpen), prescreenOpen && !form.application, prescreenState)
  const current = selectedStage || form.tracking.summary.currentStage || form.application?.currentStage || 1
  const invoice = showInvoice && !!form.application
  const invoiceIsDone = invoice && invoiceDone(form)
  return (
    <section className="af-recruitment-stages" id="af-process" aria-labelledby="af-process-title">
      <div className="af-recruitment-heading">
        <div><Route aria-hidden="true" /><h3 id="af-process-title">Recruitment stages</h3></div>
      </div>
      <div className="af-stage-mobile-picker">
        <label htmlFor="af-stage-picker">Stage</label>
        <Select id="af-stage-picker" aria-label="Choose recruitment stage" value={String(current)} disabled={!form.application || !canOpen} onChange={(event) => onOpen(Number(event.target.value))}>
          {rows.map((row) => <option key={row.stage} value={row.stage} disabled={!row.openable}>{row.stage}. {row.name}{row.key === 'current' ? ' · In progress' : row.key === 'done' ? ' · Completed' : row.key === 'failed' ? ' · Closed' : ''}</option>)}
          {invoice && <option value={INVOICE_STAGE}>{INVOICE_STAGE}. Invoice{invoiceIsDone ? ' · Generated' : ''}</option>}
        </Select>
      </div>
      <ol className="af-stage-grid">
        {rows.map((row) => (
          <li key={row.stage} data-stage={row.stage}>
            <button type="button" className={cn('af-stage-tile', `is-${row.key}`, selectedStage === row.stage && 'is-selected')} disabled={!row.openable}
              onClick={() => onOpen(row.stage)} aria-current={row.key === 'current' ? 'step' : undefined}
              aria-pressed={selectedStage === row.stage} aria-controls="af-stage-feedback"
              aria-label={`Open stage ${row.stage}: ${row.name}, ${row.key === 'locked' ? 'upcoming' : row.chip.toLowerCase()}`}>
              <span className="af-stage-tile-number" aria-hidden="true">{row.key === 'done' ? <Check /> : row.stage}</span>
              <span className="af-stage-tile-copy"><b>{row.name}</b></span>
            </button>
          </li>
        ))}
        {invoice && <li data-stage={INVOICE_STAGE}>
          <button type="button" className={cn('af-stage-tile af-stage-invoice', invoiceIsDone ? 'is-done' : undefined, selectedStage === INVOICE_STAGE && 'is-selected')}
            disabled={!canOpen} onClick={() => onOpen(INVOICE_STAGE)} aria-pressed={selectedStage === INVOICE_STAGE} aria-controls="af-stage-feedback"
            aria-label={`Open the invoice${invoiceIsDone ? ', generated' : ''}`}>
            <span className="af-stage-tile-number" aria-hidden="true">{invoiceIsDone ? <Check /> : <ReceiptText />}</span>
            <span className="af-stage-tile-copy"><b>Invoice</b></span>
          </button>
        </li>}
      </ol>
    </section>
  )
}
