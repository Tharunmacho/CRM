import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const read = path => readFile(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('payment exports keep receipts and unconfirmed advances separate, including void reasons and numeric amounts', async () => {
  const source = await read('features/application-form/components/candidate-payments.tsx')
  assert.match(source, /dataTableExcel\(excelFileName\('Payment history'\), receiptColumns, data\.payments\)/)
  assert.match(source, /rows=\{data\.payments\} columns=\{receiptColumns\}/)
  assert.match(source, /value: p => Number\(p\.amount\)/)
  assert.match(source, /p\.voidedAt \? \['Voided', p\.voidReason\]/)
  assert.match(source, /dataTableExcel\(excelFileName\('Earlier advances'\), advanceColumns, data\.availableAdvances\)/)
  assert.match(source, /rows=\{data\.availableAdvances\} columns=\{advanceColumns\}/)
})

test('preview downloads include the rows beyond the display limit and retain source row numbers', async () => {
  const agency = await read('features/clients/components/agency-import-dialog.tsx')
  assert.match(agency, /header: 'Row', width: '8%', value: row => row\.rowNumber/)
  assert.match(agency, /serial=\{false\} pageSize=\{10\} rows=\{preview\.rows\}/)
  assert.match(agency, /dataTableExcel\(excelFileName\('Agency import preview'\), columns, preview\.rows\)/)
  const todo = await read('screens/todos/todo-import.tsx')
  for (const key of ['rows', 'unplacedRows']) {
    assert.ok(todo.includes(`shown.${key}.slice(0, 50)`))
    assert.ok(todo.includes(`], shown.${key})`))
  }
})

test('standalone workbooks export the ordered record list and fetch uploads beyond the displayed page', async () => {
  const currencies = await read('screens/users/currency-card.tsx')
  assert.match(currencies, /dataTableExcel\(excelFileName\('Currencies'\), columns, sorted\)/)
  const matched = await read('screens/workflow/mapped-candidates.tsx')
  assert.match(matched, /excelFileName\(`Matched candidates \$\{TAB_TITLE\[tab\]\}`\)[\s\S]*?, rows[,)]/)
  const uploads = await read('features/leads/components/import-history.tsx')
  assert.match(uploads, /leadApi\.batches\(\w+, (?:100|EXCEL_PAGE)\)/)
  assert.match(uploads, /excelFileName\('Lead uploads'\)/)
  assert.match(uploads, /downloadBatchReport\(batch\.id\)/)
})

test('the candidate preview and each client job export the record rows on screen', async () => {
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)
  const { fileURLToPath } = await import('node:url')
  const { build } = require('esbuild')
  const src = fileURLToPath(new URL('../src/', import.meta.url))
  const bundle = await build({
    stdin: { resolveDir: src, contents: "export { CandidateCard } from './features/candidate-import/components/candidate-card'; export { excelBody } from './shared/lib/excel-table'" },
    bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic', alias: { '@': src },
    define: { 'import.meta.env': '{}' },
    external: ['react', 'react-dom', 'react-router-dom', 'lucide-react'], loader: { '.css': 'empty' },
    plugins: [{ name: 'capture-file-download', setup(plugin) {
      plugin.onResolve({ filter: /^@\/shared\/ui\/excel-button$/ }, () => ({ path: 'file-download', external: true }))
    } }],
  })
  let button
  const capture = { ExcelButton: props => { button = props; return null } }
  const compiled = { exports: {} }
  new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(
    id => id === 'file-download' ? capture : require(id), compiled, compiled.exports)
  const { CandidateCard, excelBody } = compiled.exports
  const plan = { name: 'Mira Rao', identified: true, folder: 'Folder', action: 'documents_only', issues: [],
    files: [{ path: 'z.pdf', guessed: true, pages: [2, 3] }, { path: 'a.pdf', skipped: true, problem: 'Duplicate file' }] }
  const open = { label: 'Mira Rao', chosen: { 'z.pdf': 'resume' }, kindChoices: [{ key: 'resume', label: 'Resume' }],
    pickedFiles: [], siblings: [], jobChoices: [], jobValue: '', putBack: [] }
  const html = require('react-dom/server').renderToStaticMarkup(require('react').createElement(CandidateCard, { plan, open, expanded: true, actions: {} }))
  const table = html.match(/<table class="ic-files">[\s\S]*?<\/table>/)[0]
  const headings = ['S.No', 'File', 'Treated as', 'Belongs to', 'Will be saved as']
  assert.deepEqual([...table.matchAll(/<th\b[^>]*>(.*?)<\/th>/g)].map(match => match[1].replace(/<[^>]+>/g, '')), headings)
  assert.match(table, />1<\/td>[\s\S]*?>z\.pdf<[\s\S]*?>2<\/td>[\s\S]*?>a\.pdf</)
  assert.equal(button.label, 'Download file list')
  assert.equal(button.disabled, false)
  const workbook = excelBody(button.table())
  assert.match(workbook.fileName, /^Candidate import files \d{4}-\d{2}-\d{2}\.xlsx$/)
  assert.deepEqual(workbook.columns, headings)
  assert.deepEqual(workbook.rows, [
    [1, 'z.pdf\npages 2, 3', 'Resume', 'Mira Rao', 'Mira_Rao-Resume.pdf'],
    [2, 'a.pdf', 'Duplicate file', 'Mira Rao', 'Not saved'],
  ])

  const client = await read('screens/clients/client-detail.tsx')
  assert.match(client, /<PanelHeader title="Jobs"[^]*?action=\{<ExcelButton table=\{jobsExcel\}/)
  assert.match(client, /<PanelHeader title="Candidates"[^]*?action=\{<ExcelButton table=\{candidatesExcel\} disabled=\{candidateRows.length === 0\}/)
  assert.match(client, /rows=\{jobRows\} columns=\{jobColumns\}[^]*?onView=\{jobView.onView\}/)
  assert.match(client, /rows=\{candidateRows\} columns=\{candidateColumns\}[^]*?onView=\{candidateView.onView\}/)
})

test('application record rows are numbered in display order and print filler rows stay blank', async () => {
  const paper = await read('features/application-form/components/sections.tsx')
  const tracking = await read('features/application-form/components/tracking-section.tsx')
  for (const source of [paper, tracking]) {
    assert.match(source, /<SerialHead \/>/)
    assert.match(source, /<SerialCell n=\{index \+ 1\} \/>/)
  }
  assert.match(paper, /is-print-blank[^\n]*<SerialCell \/>/)
  const fill = await read('features/application-form/fill/fill-rows.tsx')
  assert.match(fill, /<SerialHead \/>/)
  assert.match(fill, /<th scope="row">\{index \+ 1\}/)
})
