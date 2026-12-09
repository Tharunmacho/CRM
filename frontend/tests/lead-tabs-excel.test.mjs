import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'

/* The Lead sheet's Campaigns and Uploads tabs: always tables with S.No, and an Excel download of every row. */
const root = fileURLToPath(new URL('../', import.meta.url))
const bundle = await build({
  stdin: { contents: `
    export { campaignsExcel } from './src/features/leads/components/campaigns-tab'
    export { UPLOAD_EXCEL_COLUMNS } from './src/features/leads/components/import-history'
    export { tableRows } from './src/features/leads/campaigns-model'
    export { excelBody, excelTable } from './src/shared/lib/excel-table'
  `, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  alias: { '@': path.join(root, 'src') },
  external: ['react', 'react-dom', 'react/jsx-runtime', 'react-router-dom', 'lucide-react'],
  loader: { '.css': 'empty' }, logLevel: 'silent',
})
const compiled = { exports: {} }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports)
const { campaignsExcel, UPLOAD_EXCEL_COLUMNS, tableRows, excelBody, excelTable } = compiled.exports
const read = (relative) => readFile(new URL(`../src/${relative}`, import.meta.url), 'utf8')

const stat = (campaign, leads, over = {}) => ({
  campaign, form: null, leads, newToday: 1, last7Days: 2, assigned: 3, assignedPct: 37.5, contacted: 2, contactedPct: 25, interested: 1, resumeReceived: 1,
  converted: 1, conversionRate: 12.5, lastUploadAt: '2026-12-01T10:00:00Z', platform: { fb: 5, ig: 2, other: 1 },
  topPositions: [{ name: 'Welder', count: 4 }], topCountries: [{ name: 'Qatar', count: 3 }], ...over,
})

test('Campaigns Excel: S.No numbers the campaigns in the table order, the Total row closes the sheet without one', () => {
  const rows = tableRows([stat('Qatar-B', 8, { forms: [stat('Qatar-B', 5, { form: 'Welders form' })] }), stat('Dubai-A', 10)], stat(null, 18), 'leads', 'desc')
  const sheet = campaignsExcel(rows)
  assert.match(sheet.fileName, /^Lead campaigns \d{4}-\d{2}-\d{2}\.xlsx$/)
  assert.equal(sheet.sheet, 'Campaigns')
  assert.deepEqual(sheet.columns, ['S.No', 'Campaign', 'Forms', 'Leads', 'New today', 'New in 7 days', 'Assigned', 'Assigned %', 'Contacted', 'Contacted %',
    'Interested', 'Resume in', 'Converted', 'Conversion %', 'Last upload', 'Facebook', 'Instagram', 'Other platform', 'Top jobs', 'Country interest'])
  assert.deepEqual(sheet.rows.map((row) => row.slice(0, 4)), [[1, 'Dubai-A', '', 10], [2, 'Qatar-B', 'Welders form', 8], ['', 'Total', '', 18]])
  const [dubai] = sheet.rows
  assert.deepEqual(dubai.slice(6, 10), [3, 37.5, 2, 25], 'counts and percentages stay numbers Excel can add up')
  assert.equal(dubai[14], '01/12/2026')
  assert.deepEqual(dubai.slice(15), [5, 2, 1, 'Welder 4', 'Qatar 3'])
  // the request keeps that S.No: the shared download only numbers a table that has none
  const body = excelBody(sheet)
  assert.deepEqual(body.columns.slice(0, 2), ['S.No', 'Campaign'])
  assert.deepEqual(body.rows.map((row) => row[0]), [1, 2, ''])
})

test('Uploads Excel: every upload with the figures the table shows; the download numbers the rows', () => {
  const batch = {
    id: 'b1', fileName: 'Qatar leads.xlsx', fileSize: 2048, format: 'xlsx', campaignLabel: 'Qatar-B', uploadedByName: 'Asha Rao',
    createdAt: '2026-12-02T09:30:00Z', rowsTotal: 40, rowsNew: 30, rowsDuplicate: 8, rowsInvalid: 2,
  }
  const sheet = excelTable('Lead uploads.xlsx', UPLOAD_EXCEL_COLUMNS, [batch, { ...batch, id: 'b2', fileSize: 0, format: undefined, campaignLabel: null, uploadedByName: null }])
  assert.deepEqual(sheet.columns, ['File', 'Size', 'Format', 'Campaign', 'Uploaded by', 'Uploaded', 'Rows', 'New', 'Duplicates', 'Invalid'])
  assert.deepEqual(sheet.rows[0], ['Qatar leads.xlsx', '2 KB', 'XLSX', 'Qatar-B', 'Asha Rao', '02/12/2026', 40, 30, 8, 2])
  assert.deepEqual(sheet.rows[1].slice(1, 5), ['', '', '', ''], 'missing details stay blank')
  assert.deepEqual(excelBody(sheet).rows.map((row) => row[0]), [1, 2])
})

test('both tabs are tables with S.No and an Excel button; Uploads downloads every page, not only the one on screen', async () => {
  const campaigns = await read('features/leads/components/campaigns-tab.tsx')
  assert.match(campaigns, /serialStart=\{0\} unnumbered=\{isTotal\}/)
  assert.match(campaigns, /<ExcelButton table=\{\(\) => campaignsExcel\(rows\)\} disabled=\{rows\.length === 0\} \/>/)
  assert.match(campaigns, /fitColumns\(columns, boxWidth, \{\}, LEADING\)/)
  assert.doesNotMatch(campaigns, /CampaignCard|lc-cards|Sort campaigns by/)
  const uploads = await read('features/leads/components/import-history.tsx')
  assert.match(uploads, /serialStart=\{page \* pageSize\}/)
  assert.match(uploads, /fitColumns\(columns, boxWidth, \{\}, SERIAL_ROOM\)/)
  assert.match(uploads, /const EXCEL_PAGE = 100/)
  assert.match(uploads, /await leadApi\.batches\(page, EXCEL_PAGE\)/)
  assert.match(uploads, /downloadTableExcel\(excelTable\(excelFileName\('Lead uploads'\), UPLOAD_EXCEL_COLUMNS, await allUploads\(\), 'Uploads'\)\)/)
  assert.match(uploads, /\{exporting \? 'Preparing Excel…' : 'Excel'\}/, 'the same words as every other Excel button')
  assert.doesNotMatch(uploads, /ld-upload-cards|boxWidth < 800/)
})
