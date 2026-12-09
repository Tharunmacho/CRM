import { useEffect, useState } from 'react'
import { Link } from 'react-router-dom'
import { ArrowRight, RefreshCw, Search } from 'lucide-react'
import { useStore } from '@/shared/state/crm-store'
import { api } from '@/shared/api/client'
import { collectPages, excelFileName, excelTable, type ExcelColumn } from '@/shared/lib/excel-table'
import { ExcelButton } from '@/shared/ui/excel-button'
import { Button, Input, Select } from '@/shared/ui/primitives'
import { SerialCell, SerialCol, SerialHead } from '@/shared/ui/table-serial'
import { applicationFormHref } from '@/features/application-form/form-model'
import { invoiceMoney } from '@/features/application-form/invoice-model'
import { useReportData } from './report-api'
import '@/styles/fee-collections.css'
import '@/styles/ops-tables.css'

interface FeeCollectionRow {
  invoiceId: string | null; candidateId: string; applicationId: string | null; name: string; invoiceNo: string | null
  status: string; paymentStatus: string; fee: string | null; gst: string | null; total: string | null; totalInvoiced: string
  received: string; balance: string | null; credit: string; issuedAt: string | null; downloadUrl: string | null
}
interface FeeCollections {
  totals: { count: number; feeSubtotal: string; gst: string; agreedTotal: string; totalInvoiced: string; received: string; balance: string; credit: string }
  rows: FeeCollectionRow[]; total: number; limit: number; offset: number
}
const TOPICS = ['payments', 'invoices', 'reports', 'candidates']
const money = (value: string | null) => value === null ? 'Not set' : invoiceMoney(Math.round(Number(value) * 100))
const paymentLabel = (value: string) => ({ unpaid: 'Unpaid', partial: 'Part paid', paid: 'Paid', pending_fee: 'Fee not set', not_set: 'Fee not set' } as Record<string, string>)[value] ?? value.replaceAll('_', ' ')
const paymentText = (row: FeeCollectionRow) => (row.total === null ? 'Fee not set' : paymentLabel(row.paymentStatus))
const rowKey = (row: FeeCollectionRow) => row.invoiceId ?? `${row.candidateId}:${row.applicationId ?? ''}`
const feePath = (search: string, status: string, limit: number, offset: number) => `/invoices/finance-summary?${new URLSearchParams({ search, status, limit: String(limit), offset: String(offset) })}`
/** Rows per request while the Excel download reads every page (the most the server gives at once). */
const EXCEL_PAGE = 100
/** The table's columns for its Excel download (the Manage link is left out). */
const FEE_COLUMNS: ExcelColumn<FeeCollectionRow>[] = [
  { header: 'Candidate', value: row => row.name },
  { header: 'Invoice', value: row => row.invoiceNo || 'Pending invoice' },
  { header: 'Service fee', value: row => money(row.fee) },
  { header: 'GST', value: row => money(row.gst) },
  { header: 'Agreed total', value: row => money(row.total) },
  { header: 'Invoiced', value: row => money(row.totalInvoiced) },
  { header: 'Received', value: row => money(row.received) },
  { header: 'Balance', value: row => money(row.balance) },
  { header: 'Payment status', value: paymentText },
]

export function FeeCollectionsReport() {
  const store = useStore()
  const [search, setSearch] = useState('')
  const [query, setQuery] = useState('')
  const [status, setStatus] = useState('all')
  const [offset, setOffset] = useState(0)
  useEffect(() => { const timer = window.setTimeout(() => { setQuery(search.trim()); setOffset(0) }, 250); return () => window.clearTimeout(timer) }, [search])
  const { data: page, error, refreshing, refresh } = useReportData<FeeCollections>(feePath(query, status, 50, offset), store.me.id, '', TOPICS)
  const lastOffset = page ? Math.max(0, Math.ceil(page.total / page.limit) - 1) * page.limit : offset
  const data = offset <= lastOffset ? page : null
  useEffect(() => {
    if (offset > lastOffset) setOffset(current => current === offset ? lastOffset : current)
  }, [offset, lastOffset])
  /** Every record of the search and status shown, all pages, as an Excel file. */
  const feeExcel = async () => excelTable(excelFileName('Fee collections'), FEE_COLUMNS, await collectPages(async (index) => {
    const page = await api.get<FeeCollections>(feePath(query, status, EXCEL_PAGE, index * EXCEL_PAGE))
    return { rows: page.rows, total: page.total }
  }, { keyOf: rowKey }))
  return <div className="fee-collections">
    <section className="rv-card fee-collection-controls" aria-label="Fee collection filters"><label><Search aria-hidden="true" /><Input aria-label="Search candidate fees" placeholder="Search candidate or invoice" value={search} onChange={(event) => setSearch(event.target.value)} /></label><Select aria-label="Payment status" value={status} onChange={(event) => { setStatus(event.target.value); setOffset(0) }}><option value="all">All payment statuses</option><option value="unpaid">Unpaid</option><option value="partial">Part paid</option><option value="paid">Paid</option></Select><Button disabled={refreshing} onClick={refresh} icon={<RefreshCw className={refreshing ? 'animate-spin' : undefined} />}>Refresh</Button><ExcelButton disabled={!data?.total || search.trim() !== query} table={feeExcel} /></section>
    {error && <p className="rv-alert" role="alert">{error} <button type="button" onClick={refresh}>Retry</button></p>}
    {!data && !error && <p className="fee-collection-note" role="status">Loading fee collections…</p>}
    {data && <>
      <dl className="fee-collection-totals">
        {[
          ['Service fees before GST', data.totals.feeSubtotal], ['GST', data.totals.gst], ['Agreed total incl. GST', data.totals.agreedTotal],
          ['Invoiced total', data.totals.totalInvoiced], ['Actually received', data.totals.received], ['Balance to collect', data.totals.balance],
        ].map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{money(value)}</dd></div>)}
      </dl>
      {Number(data.totals.credit) > 0 && <p className="fee-collection-note">Recorded credit: {money(data.totals.credit)}.</p>}
      <section className="rv-card fee-collection-table tb-blue ops-fit ops-fees" aria-label="Candidate fee collection records"><div className="fee-collection-scroll" role="region" aria-label="Fee collection records" tabIndex={0}><table><colgroup><SerialCol /><col className="fc-name" /><col className="fc-invoice" /><col className="fc-fee" /><col className="fc-gst" /><col className="fc-total" /><col className="fc-invoiced" /><col className="fc-received" /><col className="fc-balance" /><col className="fc-status" /><col className="fc-manage" /></colgroup><thead><tr><SerialHead /><th>Candidate</th><th>Invoice</th><th>Service fee</th><th className="fc-low">GST</th><th>Agreed total</th><th className="fc-low">Invoiced</th><th>Received</th><th>Balance</th><th>Payment status</th><th><span className="sr-only">Manage</span></th></tr></thead><tbody>
        {data.rows.map((row, index) => <tr key={rowKey(row)}><SerialCell n={data.offset + index + 1} /><td><b>{row.name}</b></td><td>{row.invoiceNo || <span className="fee-pending">Pending invoice</span>}</td><td>{money(row.fee)}</td><td className="fc-low">{money(row.gst)}</td><td>{money(row.total)}</td><td className="fc-low">{money(row.totalInvoiced)}</td><td>{money(row.received)}</td><td>{money(row.balance)}</td><td><span className={`fee-payment-status is-${row.paymentStatus}`}>{paymentText(row)}</span></td><td><Link to={`${applicationFormHref(row.candidateId, null, row.applicationId)}#af-invoice`} className="fee-manage-link">Manage <ArrowRight aria-hidden="true" /></Link></td></tr>)}
        {!data.rows.length && <tr><td colSpan={11} className="fee-collection-empty">No candidates match these filters.</td></tr>}
      </tbody></table></div>
      <footer><span>{data.total ? `${data.offset + 1}–${Math.min(data.offset + data.rows.length, data.total)} of ${data.total}` : '0 records'}</span><div><Button size="sm" disabled={offset === 0 || refreshing} onClick={() => setOffset(Math.max(0, offset - data.limit))}>Previous</Button><Button size="sm" disabled={offset + data.rows.length >= data.total || refreshing} onClick={() => setOffset(offset + data.limit)}>Next</Button></div></footer></section>
    </>}
  </div>
}
