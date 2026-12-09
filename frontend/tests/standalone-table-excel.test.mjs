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
  const files = await read('features/candidate-import/components/candidate-card.tsx')
  assert.match(files, /table=\{filesExcel\}/)
  assert.match(files, /const filesExcel = [\s\S]*?\], rows\)/)
  assert.match(files, /rows\.map\(\(\{ file, pages, excluded, treatedAs, defaultKind, planned \}, index\)/)
  const client = await read('screens/clients/client-detail.tsx')
  assert.match(client, /table=\{candidateExcel\}/)
  assert.match(client, /const candidateExcel = [\s\S]*?\], rows\)/)
  assert.match(client, /rows\.map\(\(\{ application, candidate \}, index\)/)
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
