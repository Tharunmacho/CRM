import { api, fileHref } from '@/shared/api/client'

export const invoiceFieldLabels = {
  jobTitle: 'Position', clientName: 'Client Name', country: 'Country',
  companyName: 'Company name',
  issuerAddress: 'Company address',
  cin: 'CIN',
  gstin: 'GSTIN',
  phone: 'Company phone',
  email: 'Company email',
  website: 'Website',
  bankName: 'Bank name',
  bankAccount: 'Bank account',
  bankIfsc: 'IFSC',
  invoiceDate: 'Invoice date',
  invoiceNumber: 'Invoice number',
  cgstRate: 'CGST (%)',
  sgstRate: 'SGST (%)',
  subtitle: 'Company subtitle',
  documentTitle: 'Document title',
  remitterLabel: 'Remitter signature label',
  signatoryLabel: 'Authorised signature label',
  footerText: 'Footer',
  paymentMethod: 'Payment method',
  receivedAmount: 'Receipt amount',
  name: 'Invoice to', passport: 'Passport number', placeOfSupply: 'Place of supply',
  stateCode: 'State code', sacCode: 'HSN / SAC code', description: 'Description of services',
  paymentReference: 'Cheque / DD number', paymentDate: 'Cheque / DD date',
}
export type InvoiceFields = Partial<Record<keyof typeof invoiceFieldLabels, string>>
export interface CandidateInvoiceState {
  fields: InvoiceFields
  candidateId: string
  applicationId: string | null
  canEdit: boolean
  canRevise?: boolean
  status: 'pending_assignment' | 'pending_ticket' | 'pending_fee' | 'pending_configuration' | 'pending_generation' | 'issued'
  serviceFee: string | null
  currency: 'INR'
  ticketUploaded: boolean
  lockVersion: number
  missingConfiguration: string[]
  error?: string | null
  taxRates?: { cgst: string; sgst: string }
  issuer?: { companyName: string; gstin: string }
  invoice: { id: string; number: string | null; issuedAt: string | null; subtotal: string | null; cgstRate: string; sgstRate: string; cgst: string | null; sgst: string | null; total: string | null; documentUrl?: string; downloadUrl: string | null } | null
}

export interface InvoiceSettingsFields {
  companyName: string
  address: string
  gstin: string
  invoicePrefix: string
  nextNumber: number | null
  cgstRate: string
  sgstRate: string
  sacCode: string
  bankName: string
  bankAccount: string
  bankIfsc: string
}
export interface InvoiceSettingsState { canEdit: boolean; configured: boolean; missing: string[]; settings: InvoiceSettingsFields; lockVersion: number }

function invoicePath(candidateId: string, applicationId?: string | null, suffix = '') {
  const query = applicationId ? `?applicationId=${encodeURIComponent(applicationId)}` : ''
  return `/candidates/${encodeURIComponent(candidateId)}/invoice${suffix}${query}`
}

export const invoicePreviewPath = (candidateId: string, applicationId?: string | null) => '/api' + invoicePath(candidateId, applicationId, '/preview')

export const loadCandidateInvoice = (candidateId: string, applicationId?: string | null) => api.get<CandidateInvoiceState>(invoicePath(candidateId, applicationId))
export const saveCandidateFee = (candidateId: string, applicationId: string | null, serviceFee: string | null, lockVersion: number, fields?: InvoiceFields) =>
  api.put<CandidateInvoiceState>(invoicePath(candidateId, applicationId), { serviceFee, applicationId, lockVersion, fields })
export const reviseCandidateInvoice = (candidateId: string, applicationId: string | null, serviceFee: string, lockVersion: number, fields: InvoiceFields) =>
  api.post<CandidateInvoiceState>(invoicePath(candidateId, applicationId, '/revise'), { applicationId, serviceFee, lockVersion, fields })
export const reconcileCandidateInvoice = (candidateId: string, applicationId?: string | null) =>
  api.post<CandidateInvoiceState>(invoicePath(candidateId, applicationId, '/reconcile'), { applicationId: applicationId ?? undefined })
export const loadInvoiceSettings = () => api.get<InvoiceSettingsState>('/invoice-settings')
export const saveInvoiceSettings = (settings: InvoiceSettingsFields, lockVersion: number) => api.put<InvoiceSettingsState>('/invoice-settings', { ...settings, lockVersion })

export async function previewInvoiceChanges(candidateId: string, applicationId: string | null, serviceFee: string, fields: InvoiceFields, lockVersion: number) {
  const response = await fetch(fileHref(invoicePreviewPath(candidateId, applicationId)), {
    method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ applicationId, serviceFee, fields, lockVersion }),
  })
  if (!response.ok) throw new Error('The invoice preview could not be prepared. Check the fields and try again.')
  return response.blob()
}
