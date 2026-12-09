import { useCallback, useEffect, useState } from 'react'
import { Download, FileSpreadsheet, Eye, Loader2, Trash2 } from 'lucide-react'
import { liveInterval } from '@/shared/state/live'
import { useOptionalStore } from '@/shared/state/crm-store'
import { downloadTableExcel } from '@/shared/api/table-excel'
import { collectPages, excelFileName, excelTable, type ExcelColumn } from '@/shared/lib/excel-table'
import { EmptyState } from '@/shared/ui/display'
import { Button } from '@/shared/ui/primitives'
import { DbTable, leadingWidth, useElementWidth, type DbColumn } from '@/features/candidates/components/db-table'
import { fitColumns } from '@/features/candidates/components/column-fit'
import { Pager } from '@/features/candidates/components/db-parts'
import { downloadBatchReport, leadApi, type UploadDeletionResult } from '../lead-api'
import { createdParts, formatBytes, type LeadBatch } from '../lead-model'
import { DeleteUploadDialog } from './delete-upload-dialog'

/** Room the table keeps for S.No before its own columns. */
const SERIAL_ROOM = leadingWidth({ serial: true })
/** The most uploads one request may ask for (the API's page size limit). */
const EXCEL_PAGE = 100

/** The Uploads sheet: every upload with the figures the table shows (Excel adds S.No in front). */
export const UPLOAD_EXCEL_COLUMNS: ExcelColumn<LeadBatch>[] = [
  { header: 'File', value: (b) => b.fileName },
  { header: 'Size', value: (b) => (b.fileSize ? formatBytes(b.fileSize) : '') },
  { header: 'Format', value: (b) => b.format?.toUpperCase() },
  { header: 'Campaign', value: (b) => b.campaignLabel },
  { header: 'Uploaded by', value: (b) => b.uploadedByName },
  { header: 'Uploaded', value: (b) => new Date(b.createdAt) },
  { header: 'Rows', value: (b) => b.rowsTotal },
  { header: 'New', value: (b) => b.rowsNew },
  { header: 'Duplicates', value: (b) => b.rowsDuplicate },
  { header: 'Invalid', value: (b) => b.rowsInvalid },
]

/** Every upload in the list's order, not just the page on screen. */
async function allUploads(): Promise<LeadBatch[]> {
  return collectPages(async page => {
    const result = await leadApi.batches(page, EXCEL_PAGE)
    return { rows: result.items, total: result.total }
  }, { keyOf: batch => batch.id })
}

interface Props {
  supervisor: boolean
  canAdmin: boolean
  onViewBatch: (batchId: string) => void
  /** Re-read when this changes (a new upload finished). */
  refreshKey: number
  onUpload?: () => void
  onDeleted: (result: UploadDeletionResult) => void
}

/**
 * Every upload: which file, who uploaded it, when, and how many leads were new, duplicates or invalid. Always a table: when its
 * columns do not fit the box (a phone, a narrow window) it scrolls sideways. Excel holds every upload, not only this page.
 */
export function ImportHistory({ supervisor, canAdmin, onViewBatch, refreshKey, onUpload, onDeleted }: Props) {
  const store = useOptionalStore()
  const [data, setData] = useState<Awaited<ReturnType<typeof leadApi.batches>> | null>(null)
  const [requestedPage, setPage] = useState(0)
  const [requestedPageSize, setPageSize] = useState(20)
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState('')
  const [deleting, setDeleting] = useState<LeadBatch | null>(null)
  const [exporting, setExporting] = useState(false)
  const [boxRef, boxWidth] = useElementWidth<HTMLDivElement>()

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const result = await leadApi.batches(requestedPage, requestedPageSize, signal)
      if (signal?.aborted) return
      const lastPage = Math.max(0, Math.ceil(result.total / result.pageSize) - 1)
      if (result.page > lastPage) { setPage(lastPage); return }
      setData(result); setError('')
    } catch (e) {
      if (!signal?.aborted) setError(e instanceof Error ? e.message : 'We could not load the uploads.')
    } finally {
      if (!signal?.aborted) setLoading(false)
    }
  }, [requestedPage, requestedPageSize])

  useEffect(() => {
    const controller = new AbortController()
    setLoading(true)
    void load(controller.signal)
    const stop = liveInterval(() => load(controller.signal), 120_000, ['leads'], { debounceMs: 800 })
    return () => { controller.abort(); stop() }
  }, [load, refreshKey])

  const report = async (batch: LeadBatch) => {
    setBusyId(batch.id); setError('')
    try { await downloadBatchReport(batch.id) } catch (e) { setError(e instanceof Error ? e.message : 'We could not make the report.') } finally { setBusyId('') }
  }

  const excel = async () => {
    setExporting(true)
    try {
      await downloadTableExcel(excelTable(excelFileName('Lead uploads'), UPLOAD_EXCEL_COLUMNS, await allUploads(), 'Uploads'))
    } catch (e) {
      store?.notify(e instanceof Error && e.message ? e.message : 'The Excel file could not be created. Please try again.', 'warn')
    } finally {
      setExporting(false)
    }
  }

  const actions = (batch: LeadBatch) => <span className="ld-batch-acts">
    <Button variant="secondary" icon={<Eye className="h-4 w-4" />} onClick={() => onViewBatch(batch.id)}>View</Button>
    {supervisor && <Button variant="secondary" icon={busyId === batch.id ? <Loader2 className="ld-spin h-4 w-4" /> : <Download className="h-4 w-4" />} disabled={busyId === batch.id} onClick={() => void report(batch)}>Report (Excel)</Button>}
    {canAdmin && <Button variant="secondary" icon={<Trash2 className="h-4 w-4" />} aria-label={`Permanently delete upload ${batch.fileName}`} onClick={() => setDeleting(batch)}>Delete</Button>}
  </span>

  const columns: DbColumn<LeadBatch>[] = [
    {
      key: 'file', header: 'File', width: 300, align: 'left',
      render: (b) => (
        <span className="ld-file-cell" title={b.fileName}>
          <span className="ld-file-icon is-small" aria-hidden="true"><FileSpreadsheet size={16} /></span>
          <span className="ld-file-text"><strong>{b.fileName}</strong><small>{[b.fileSize ? formatBytes(b.fileSize) : '', b.format?.toUpperCase(), b.campaignLabel].filter(Boolean).join(' · ') || ' '}</small></span>
        </span>
      ),
    },
    { key: 'by', header: 'Uploaded by', width: 140, align: 'center', render: (b) => <span className="db-clamp">{b.uploadedByName || '–'}</span> },
    {
      key: 'when', header: 'Uploaded', width: 110, align: 'center',
      render: (b) => { const parts = createdParts(b.createdAt); return parts ? <span className="db-2l" title={new Date(b.createdAt).toLocaleString()}><strong className="db-num">{parts.day}</strong><small>{parts.year}</small></span> : <span className="db-muted">–</span> },
    },
    { key: 'total', header: 'Rows', width: 70, align: 'center', render: (b) => <span className="tnum db-num">{b.rowsTotal.toLocaleString()}</span> },
    { key: 'new', header: 'New', width: 70, align: 'center', render: (b) => <span className="db-tone is-ok tnum">{b.rowsNew.toLocaleString()}</span> },
    { key: 'dup', header: 'Duplicates', width: 96, align: 'center', render: (b) => <span className={`db-tone tnum ${b.rowsDuplicate ? 'is-warn' : 'is-quiet'}`}>{b.rowsDuplicate.toLocaleString()}</span> },
    { key: 'invalid', header: 'Invalid', width: 76, align: 'center', render: (b) => <span className={`db-tone tnum ${b.rowsInvalid ? 'is-bad' : 'is-quiet'}`}>{b.rowsInvalid.toLocaleString()}</span> },
    {
      key: 'actions', header: 'Actions', width: canAdmin ? 330 : 220, align: 'center', render: actions,
    },
  ]

  const fit = fitColumns(columns, boxWidth, {}, SERIAL_ROOM)

  let content
  if (loading && !data) content = <p role="status" className="ld-loading">Loading uploads…</p>
  else if (error && !data) content = <EmptyState title="We could not load the uploads" description={error} action={<Button variant="primary" onClick={() => void load()}>Try again</Button>} />
  else if (!data || data.items.length === 0) content = <EmptyState title="No uploads yet" action={onUpload ? <Button variant="primary" onClick={onUpload}>Upload leads</Button> : undefined} />
  else {
    const { page, pageSize } = data
    content = <>
      <div className="lc-bar">
        <p className="lc-sum" role="status"><strong>{data.total.toLocaleString()}</strong> {data.total === 1 ? 'upload' : 'uploads'}</p>
        <div className="lc-tools">
          <Button variant="secondary" icon={<Download aria-hidden="true" />} disabled={exporting} aria-busy={exporting || undefined} onClick={() => void excel()}>{exporting ? 'Preparing Excel…' : 'Excel'}</Button>
        </div>
      </div>
      {error && <p role="alert" className="db-alert">{error}</p>}
      <div className="db-box ld-batches"><DbTable<LeadBatch> variant="grid" fit overflow={!fit.fits} serialStart={page * pageSize} label="Uploads" rows={data.items} columns={columns} rowKey={batch => batch.id} /></div>
      <Pager page={page} pageSize={pageSize} total={data.total} noun="uploads" onPage={setPage} onPageSize={size => { setPageSize(size); setPage(0) }} />
    </>
  }
  return (
    <>
      <div ref={boxRef}>{content}</div>
      {canAdmin && deleting && <DeleteUploadDialog key={deleting.id} batch={deleting} onClose={() => setDeleting(null)} onRefresh={() => { setDeleting(null); void load() }} onDeleted={result => {
        setDeleting(null); setPage(0)
        setData(current => current ? { ...current, items: current.items.filter(batch => batch.id !== result.batchId), total: Math.max(0, current.total - 1) } : null)
        onDeleted(result)
      }} />}
    </>
  )
}
