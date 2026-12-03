import { useCallback, useEffect, useRef, useState } from 'react'
import { Download, FileText, Loader2, Printer, RefreshCw, Save } from 'lucide-react'
import { ApiError, fileHref } from '@/shared/api/client'
import { liveInterval } from '@/shared/state/live'
import { Button, Field, Input } from '@/shared/ui/primitives'
import { FileLink } from '@/shared/ui/file-drop'
import { invoiceFieldLabels, previewInvoiceChanges, type InvoiceFields, invoicePreviewPath, loadCandidateInvoice, reconcileCandidateInvoice, reviseCandidateInvoice, saveCandidateFee, type CandidateInvoiceState } from '../invoice-api'
import { feePaise, feePreview, invoiceMoney } from '../invoice-model'
import { Sheet } from '@/shared/ui/overlay'
import { CandidatePaymentsPanel } from './candidate-payments'
import '@/styles/candidate-invoice.css'

export function InvoiceCard({ candidateId, applicationId, clientName, jobTitle, canWork, onChanged }: {
  candidateId: string; applicationId?: string | null; clientName?: string; jobTitle?: string; canWork: boolean; onChanged: () => void
}) {
  const [state, setState] = useState<CandidateInvoiceState | null>(null)
  const [overrides, setOverrides] = useState<InvoiceFields>({})
  const [previewBlob, setPreviewBlob] = useState('')
  useEffect(() => () => { if (previewBlob) URL.revokeObjectURL(previewBlob) }, [previewBlob])
  const [fee, setFee] = useState('')
  const [revising, setRevising] = useState(false)
  const revisionActive = useRef(false)
  const [edited, setEdited] = useState(false)
  const editedRef = useRef(edited); editedRef.current = edited
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [conflict, setConflict] = useState(false)
  const [previewOpen, setPreviewOpen] = useState(false)
  const context = `${candidateId}:${applicationId ?? ''}`
  const contextRef = useRef(context); contextRef.current = context
  const changed = useRef(onChanged); changed.current = onChanged
  const reading = useRef(0)
  const writing = useRef(false)
  const attempted = useRef('')
  const previousInvoice = useRef<string | null>(null)
  const editVersion = useRef<number | null>(null)
  const linkedContext = useRef('')

  const accept = useCallback((value: CandidateInvoiceState, key: string) => {
    if (contextRef.current !== key) return
    setState(value)
    const issuedId = value.status === 'issued' ? value.invoice?.id ?? null : null
    if (issuedId && issuedId !== previousInvoice.current) changed.current()
    previousInvoice.current = issuedId
  }, [])

  const refresh = useCallback(async () => {
    if (!canWork || writing.current || revisionActive.current) return
    const request = ++reading.current
    try { const value = await loadCandidateInvoice(candidateId, applicationId); if (request === reading.current && !writing.current) { accept(value, context); if (!editedRef.current) setError('') } }
    catch (cause) { if (request === reading.current && contextRef.current === context) setError(cause instanceof Error ? cause.message : 'Invoice details could not be loaded.') }
  }, [candidateId, applicationId, canWork, context, accept])

  useEffect(() => {
    revisionActive.current = false; setRevising(false)
    setOverrides({}); setPreviewBlob(''); setState(null); setFee(''); setEdited(false); setError(''); setConflict(false); setBusy(false); setPreviewOpen(false)
    attempted.current = ''; previousInvoice.current = null; writing.current = false
    editVersion.current = null
    void refresh()
    const stop = canWork ? liveInterval(() => refresh(), 30_000, ['documents', 'applications', 'candidates', 'invoice_settings', 'invoices']) : () => {}
    return () => { reading.current++; stop() }
  }, [refresh, canWork])

  useEffect(() => {
    if (!revising && state && (!edited || state.status === 'issued')) { setFee(state.serviceFee ?? ''); if (state.status === 'issued') { setEdited(false); editVersion.current = null } }
  }, [state?.serviceFee, state?.status, edited, revising])

  useEffect(() => {
    if (!state || window.location.hash !== '#af-invoice' || linkedContext.current === context) return
    linkedContext.current = context
    document.getElementById('af-invoice')?.scrollIntoView({ block: 'start' })
  }, [state, context])

  const reconcile = useCallback(async () => {
    if (!canWork || writing.current) return
    writing.current = true; reading.current++; setBusy(true); setError('')
    try { accept(await reconcileCandidateInvoice(candidateId, applicationId), context) }
    catch (cause) { if (contextRef.current === context) setError(cause instanceof Error ? cause.message : 'The invoice could not be prepared. Try again.') }
    finally { if (contextRef.current === context) { writing.current = false; setBusy(false) } }
  }, [candidateId, applicationId, canWork, context, accept])

  // Existing tickets become eligible when their actual fee or billing setup is saved.
  // Reconciliation is idempotent on the server and never advances a recruitment stage.
  useEffect(() => {
    if (!state || state.status === 'issued' || state.status === 'pending_assignment' || state.error || !state.ticketUploaded || !state.serviceFee || state.missingConfiguration.length || writing.current) return
    const key = `${context}:${state.lockVersion}:${state.status}`
    if (attempted.current === key) return
    attempted.current = key
    void reconcile()
  }, [state, context, reconcile])

  const parsed = feePaise(fee)
  const cgstRate = state?.status === 'issued' ? state.invoice?.cgstRate ?? '9.00' : state?.taxRates?.cgst ?? state?.invoice?.cgstRate ?? '9.00'
  const sgstRate = state?.status === 'issued' ? state.invoice?.sgstRate ?? '9.00' : state?.taxRates?.sgst ?? state?.invoice?.sgstRate ?? '9.00'
  const preview = feePreview(fee, overrides.cgstRate || cgstRate, overrides.sgstRate || sgstRate)
  const issued = state?.status === 'issued'
  const canRevise = canWork && issued && state.canRevise === true
  const canEdit = issued ? canRevise && revising : canWork && state?.canEdit === true
  const fields: InvoiceFields = {
    ...(state?.fields?.clientName == null && clientName ? { clientName } : {}),
    ...(state?.fields?.jobTitle == null && jobTitle ? { jobTitle } : {}),
    ...overrides,
  }
  const discard = () => {
    revisionActive.current = false; setRevising(false); setEdited(false); setOverrides({})
    setFee(state?.serviceFee ?? ''); setPreviewBlob(''); setError(''); setConflict(false); editVersion.current = null
  }
  const save = async (clear = false) => {
    if (!state || !canEdit || (!clear && parsed === null) || writing.current) return
    writing.current = true; reading.current++; setBusy(true); setError('')
    try {
      const value = issued
        ? await reviseCandidateInvoice(candidateId, state.applicationId, ((parsed ?? 0) / 100).toFixed(2), editVersion.current ?? state.lockVersion, fields)
        : await saveCandidateFee(candidateId, state.applicationId, clear ? null : ((parsed ?? 0) / 100).toFixed(2), editVersion.current ?? state.lockVersion, clear ? undefined : fields)
      if (contextRef.current !== context) return
      revisionActive.current = false; setRevising(false)
      accept(value, context); setOverrides({}); setPreviewBlob(''); setPreviewOpen(!clear); setFee(value.serviceFee ?? ''); setEdited(false); setConflict(false); editVersion.current = null; changed.current()
    } catch (cause) { if (contextRef.current === context) { setError(cause instanceof Error ? cause.message : 'The service fee was not saved.'); setConflict(cause instanceof ApiError && cause.isConflict) } }
    finally { if (contextRef.current === context) { writing.current = false; setBusy(false) } }
  }
  const serverInvoice = state?.invoice
  const savedAmounts = serverInvoice && [serverInvoice.subtotal, serverInvoice.cgst, serverInvoice.sgst, serverInvoice.total].every((value) => value !== null && Number.isFinite(Number(value)))
    ? { subtotal: Math.round(Number(serverInvoice.subtotal) * 100), cgst: Math.round(Number(serverInvoice.cgst) * 100), sgst: Math.round(Number(serverInvoice.sgst) * 100), total: Math.round(Number(serverInvoice.total) * 100) } : null
  const amounts = edited ? preview : savedAmounts ?? preview
  const pdf = issued && state?.applicationId && serverInvoice?.downloadUrl ? serverInvoice.documentUrl ?? serverInvoice.downloadUrl : state?.applicationId && state.serviceFee ? invoicePreviewPath(candidateId, state.applicationId) : null
  const openPreview = async () => {
    if (!edited && pdf) { setPreviewBlob(''); setPreviewOpen(true); return }
    if (!state || parsed === null || busy) return
    setBusy(true); setError('')
    try {
      const blob = await previewInvoiceChanges(candidateId, state.applicationId, (parsed / 100).toFixed(2), fields, editVersion.current ?? state.lockVersion)
      if (contextRef.current === context) { setPreviewBlob(URL.createObjectURL(blob)); setPreviewOpen(true) }
    } catch (cause) { if (contextRef.current === context) setError(cause instanceof Error ? cause.message : 'Preview failed.') }
    finally { if (contextRef.current === context) setBusy(false) }
  }
  const viewer = previewBlob || (pdf ? fileHref(pdf) : '')
  const message = !canWork ? 'Invoice access is restricted.' : state?.status === 'pending_assignment' ? 'Select a client and job to prepare an invoice.' : state?.error

  return <section className="af-invoice" id="af-invoice" aria-labelledby="af-invoice-title" data-invoice-status={state?.status ?? 'loading'}>
    <header className="af-invoice-heading">
      <div><span className="af-invoice-icon"><FileText aria-hidden="true" /></span><div><h3 id="af-invoice-title">Candidate invoice</h3>{issued && <p>{serverInvoice?.number}</p>}</div></div>
      {canRevise && !revising && <Button disabled={busy} onClick={() => {
        reading.current++; revisionActive.current = true; editVersion.current = state.lockVersion
        setOverrides({}); setFee(state.serviceFee ?? ''); setError(''); setConflict(false); setRevising(true)
      }}>Edit invoice</Button>}
    </header>
    {message && <p className="af-invoice-hint" role="status">{message}</p>}
    {error && <p className="af-note is-error" role="alert">{error} {(!state || conflict) && <button type="button" disabled={busy} onClick={() => { if (conflict) discard(); void refresh() }}>{conflict ? 'Reload saved fee' : 'Retry'}</button>}</p>}
    {state && canWork && state.status !== 'pending_assignment' && <div className="af-invoice-body">
      <div className="af-invoice-fee">
        <Field label="Service fee before GST (₹)" error={edited && fee !== '' && parsed === null ? 'Enter a positive amount with up to two decimal places.' : undefined}>
          <Input aria-label="Service fee before GST" type="text" inputMode="decimal" value={fee} readOnly={!canEdit} disabled={busy} placeholder="Enter actual service fee" onChange={(event) => { editVersion.current ??= state.lockVersion; setFee(event.target.value); setEdited(true) }} />
        </Field>
        {canEdit && <details open={revising || undefined}><summary>Edit invoice details</summary>
          <div className="af-invoice-settings-grid">{(Object.keys(invoiceFieldLabels) as (keyof InvoiceFields)[]).map(key =>
            <Field key={key} label={invoiceFieldLabels[key]}><Input aria-label={invoiceFieldLabels[key]}
              type={(key === 'paymentDate' || key === 'invoiceDate') ? 'date' : 'text'} maxLength={key === 'stateCode' ? 2 : undefined}
              readOnly={issued && key === 'invoiceNumber'}
              value={issued && key === 'invoiceNumber' ? serverInvoice?.number ?? '' : fields[key] ?? state.fields?.[key] ?? ''} disabled={busy}
              onChange={event => { editVersion.current ??= state.lockVersion; setOverrides({ ...overrides, [key]: event.target.value }); setEdited(true) }} /></Field>
          )}</div></details>}
        {canEdit && <Button variant="primary" disabled={busy || conflict || parsed === null || (!edited && state.serviceFee !== null)} icon={busy ? <Loader2 className="animate-spin" /> : <Save />} onClick={() => void save()}>{busy ? 'Saving…' : issued ? 'Save revised invoice' : 'Save and preview invoice'}</Button>}
      </div>
      {amounts && <dl className="af-invoice-totals" aria-label={edited ? 'Invoice amount preview' : 'Invoice amounts'}>
        <div><dt>Service fee</dt><dd>{invoiceMoney(amounts.subtotal)}</dd></div><div><dt>CGST · {Number(overrides.cgstRate || cgstRate)}%</dt><dd>{invoiceMoney(amounts.cgst)}</dd></div><div><dt>SGST · {Number(overrides.sgstRate || sgstRate)}%</dt><dd>{invoiceMoney(amounts.sgst)}</dd></div><div className="af-invoice-total"><dt>{edited ? 'Total preview' : 'Total'}</dt><dd>{invoiceMoney(amounts.total)}</dd></div>
      </dl>}
    </div>}
    {(pdf || (canEdit && (edited || parsed !== null)) || state?.serviceFee) && <div className="af-invoice-actions">
      {(issued || parsed !== null) && <Button disabled={busy} icon={<Printer />} onClick={() => void openPreview()}>Preview invoice</Button>}
      {pdf && !edited && <FileLink url={pdf} download className="af-invoice-link"><Download />Download PDF</FileLink>}
      {canEdit && (edited || revising) && <Button disabled={busy} onClick={discard}>{revising ? 'Cancel' : 'Discard changes'}</Button>}
      {canEdit && !issued && state?.serviceFee && <Button disabled={busy} onClick={() => { if (window.confirm('Delete the saved invoice draft?')) void save(true) }}>Delete draft</Button>}
      <Sheet open={previewOpen && Boolean(viewer)} onClose={() => { setPreviewOpen(false); setPreviewBlob('') }} title="Invoice preview" width="xl"
        footer={previewBlob ? <a href={previewBlob} download="draft-invoice.pdf" className="af-invoice-link"><Download />Download PDF</a> :
          pdf && <FileLink url={pdf} download className="af-invoice-link"><Download />Download PDF</FileLink>}>
        <iframe key={viewer} title="Invoice PDF" src={viewer} style={{ width: '100%', height: '76vh', border: 0 }} />
      </Sheet>
    </div>}
    {state?.status === 'pending_generation' && <Button size="sm" disabled={busy} onClick={() => void reconcile()} icon={<RefreshCw />}>Retry invoice</Button>}
    {state?.serviceFee && state.applicationId && canWork && <CandidatePaymentsPanel key={`${candidateId}:${state.applicationId}`} candidateId={candidateId} applicationId={state.applicationId} revision={`${state.lockVersion}:${state.status}:${state.serviceFee ?? ''}`} />}
  </section>
}
