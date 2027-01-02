import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const read = (relative) => readFile(new URL(relative, import.meta.url), 'utf8')

test('the admin and the MD get a 14th tile, Invoice, after the 13 stages; it opens the invoice where a stage opens', async () => {
  const tiles = await read('../src/features/application-form/components/recruitment-stages.tsx')
  assert.match(tiles, /export const INVOICE_STAGE = TOTAL_STAGES \+ 1/)
  assert.match(tiles, /\{invoice && <li data-stage=\{INVOICE_STAGE\}>/)          // only when asked for (the admin / MD) and with a job
  assert.match(tiles, /const invoice = showInvoice && !!form\.application/)
  const page = await read('../src/screens/candidates/application-form.tsx')
  assert.match(page, /showInvoice=\{canSeeInvoice\}/)                          // store.can('view_invoices'): Admin and MD only
  assert.match(page, /canSeeInvoice && selectedStage === INVOICE_STAGE && <div className="af-stage-feedback"[\s\S]{0,200}<InvoiceCard/)
  assert.match(page, /selectedStage !== INVOICE_STAGE && <div className="af-stage-feedback"/)   // the stage form is never asked for stage 14
})

test('a finished placement reads Travelled, not Deployed, in the stage field', async () => {
  const tiles = await read('../src/features/application-form/components/recruitment-stages.tsx')
  assert.match(tiles, /deployed \? 'Travelled'/)
  assert.doesNotMatch(tiles, /'Deployed'/)
})
