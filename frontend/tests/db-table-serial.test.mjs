import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

/*
 * S.No in the shared DbTable (Data Bank, Matched candidates, the Lead sheet, Campaigns, Uploads): its own 56px column right after the
 * arrow and the checkbox, numbered on from the page, skipping a total row; and the narrow-screen fallback that keeps the table (never
 * cards) at its columns' least widths so it scrolls sideways.
 */
const root = fileURLToPath(new URL('../', import.meta.url))
const bundle = await build({
  stdin: { contents: `
    export { DbTable, leadingWidth, SERIAL_WIDTH } from './src/features/candidates/components/db-table'
    export { fitColumns } from './src/features/candidates/components/column-fit'
  `, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  alias: { '@': path.join(root, 'src') },
  external: ['react', 'react-dom', 'react/jsx-runtime', 'react-router-dom', 'lucide-react'],
  loader: { '.css': 'empty' }, logLevel: 'silent',
})
const compiled = { exports: {} }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports)
const { DbTable, leadingWidth, SERIAL_WIDTH, fitColumns } = compiled.exports
const read = (relative) => readFile(new URL(`../src/${relative}`, import.meta.url), 'utf8')

const columns = [
  { key: 'name', header: 'Campaign', width: 200, align: 'center', render: (row) => row.name },
  { key: 'leads', header: 'Leads', width: 100, align: 'center', render: (row) => String(row.leads) },
]
const rows = [{ id: 'a', name: 'Alpha', leads: 1 }, { id: 'total', name: 'Total', leads: 3, total: true }, { id: 'b', name: 'Beta', leads: 2 }]
const render = (props = {}) => renderToStaticMarkup(React.createElement(DbTable, {
  rows, columns, rowKey: (row) => row.id, label: 'Campaigns', variant: 'grid', fit: true, ...props,
}))
const serials = (html) => [...html.matchAll(/<td class="db-td-serial tnum">(\d*)<\/td>/g)].map((match) => match[1])

test('S.No is 56px; with it the arrow and the checkbox take a column of their own, without it they stay in the first cell', () => {
  assert.equal(SERIAL_WIDTH, 56)
  assert.equal(leadingWidth({ serial: true }), 56)
  assert.equal(leadingWidth({ serial: true, expandable: true }), 36 + 56)
  assert.equal(leadingWidth({ serial: true, selectable: true }), 42 + 56)
  assert.equal(leadingWidth({ serial: true, selectable: true, expandable: true }), 60 + 56)
  assert.equal(leadingWidth({ serial: false, selectable: true, expandable: true }), 0, 'a fit table without S.No is unchanged')
  assert.equal(leadingWidth({ serial: false, selectable: true, fit: false }), 42)
  assert.equal(leadingWidth({ serial: false }), 0)
})

test('S.No heads the first column and numbers the rows on from the page; a Total row takes no number', () => {
  const html = render({ serialStart: 20, unnumbered: (row) => Boolean(row.total) })
  assert.match(html, /<thead><tr><th class="db-th-serial">S\.No<\/th><th class="is-center"/)
  assert.deepEqual(serials(html), ['21', '', '22'])
  // before the box is measured every column is a share of the row: S.No's is its 56px of 56 + 200 + 100 (then it keeps 56px)
  assert.match(html, /<colgroup><col style="width:15\.730%"\/><col style="width:56\.180%"\/><col style="width:28\.090%"\/><\/colgroup>/)
  assert.deepEqual(serials(render({ serialStart: 0 })), ['1', '2', '3'])
})

test('with an expandable row, the arrow sits in its own column before S.No and the opened row spans both', () => {
  const html = render({ serialStart: 0, expandedIds: ['a'], onToggleExpand() {}, renderExpanded: (row) => `More about ${row.name}` })
  assert.match(html, /<thead><tr><th class="db-th-check"><span class="sr-only">Show all fields<\/span><\/th><th class="db-th-serial">S\.No<\/th>/)
  assert.match(html, /<td class="db-td-check"><span class="db-selcell"><button type="button" class="db-expand is-open"/)
  assert.match(html, /<tr class="db-xrow"><td colSpan="4">More about Alpha<\/td><\/tr>/)
  assert.doesNotMatch(html, /is-select/, 'nothing is merged into the first column any more')
})

test('a table without S.No is unchanged: no number column', () => {
  const html = render()
  assert.doesNotMatch(html, /db-th-serial|db-td-serial|S\.No/)
})

test('the Lead Sheet starts with S.No and groups all row controls in the trailing Actions cell', () => {
  const actions = { key: 'actions', header: 'Actions', width: 124, align: 'center', render: () => 'Row menu' }
  for (const selectable of [false, true]) {
    const html = render({
      columns: [...columns, actions], controlsColumn: 'actions', serialStart: 25, selectable,
      expandedIds: ['a'], onToggleExpand() {}, renderExpanded: (row) => 'More about ' + row.name,
      overflow: true,
    })
    assert.match(html, /<thead><tr><th class="db-th-serial">S\.No<\/th>/)
    assert.deepEqual(serials(html), ['26', '27', '28'])
    assert.doesNotMatch(html, /db-th-check|db-td-check/)
    const head = html.match(/<thead>.*?<\/thead>/)[0]
    assert.equal(head.includes('Select all rows on this page'), selectable)
    const row = html.match(/<tbody><tr.*?<\/tr>/)[0]
    assert.match(row, /<td class="is-center"><span class="db-selcell"><button[^>]*aria-expanded="true"[\s\S]*?Row menu<\/span><\/td><\/tr>$/)
    assert.equal(row.includes('Select this row'), selectable)
    assert.match(html, /<tr class="db-xrow"><td colSpan="4">More about Alpha<\/td><\/tr>/)
  }
})

test('too narrow for its required columns, a fit table keeps their least widths and scrolls sideways (never cards)', () => {
  const lead = leadingWidth({ serial: true })
  const fit = fitColumns(columns, 300, {}, lead)
  assert.equal(fit.fits, false, '200 + 100 + S.No do not fit a 300px box')
  assert.equal(fitColumns(columns, 200 + 100 + lead + 16, {}, lead).fits, true, 'S.No and the scrollbar gutter are counted')
  const html = render({ serialStart: 0, overflow: !fit.fits })
  assert.match(html, /<table class="db-tbl is-grid is-fit is-overflow is-bank" aria-label="Campaigns" style="min-width:356px">/)
  assert.match(html, /<colgroup><col style="width:56px"\/><col style="width:200px"\/><col style="width:100px"\/><\/colgroup>/)
  const roomy = render({ serialStart: 0 })
  assert.match(roomy, /<table class="db-tbl is-grid is-fit is-bank" aria-label="Campaigns">/, 'a table that fits fills its box with shares')
})

test('the Data Bank and Matched candidates number their rows on from the page and keep the room S.No takes', async () => {
  const bank = await read('screens/candidates/data-bank.tsx')
  assert.match(bank, /const reserved = leadingWidth\(\{ serial: true \}\)/)
  assert.match(bank, /controlsColumn="actions"/)
  assert.doesNotMatch(bank, /renderExpanded|Expand all rows/)
  assert.match(bank, /fitColumns\(allColumns, boxWidth, \{ \.\.\.columnChoices, source: true \}, reserved\)/)
  assert.match(bank, /serialStart=\{result \? result\.page \* result\.size : 0\}/)
  const matched = await read('screens/workflow/mapped-candidates.tsx')
  assert.match(matched, /serialStart=\{page \* PAGE_SIZE\}/)
})

test('Matched candidates downloads the rows of its tab in Excel (S.No is added by the download)', async () => {
  const matched = await read('screens/workflow/mapped-candidates.tsx')
  assert.match(matched, /actions=\{<ExcelButton table=\{excel\} disabled=\{rows\.length === 0\} \/>\}/)
  const sheet = matched.slice(matched.indexOf('const excel = () => excelTable('), matched.indexOf('], rows, TAB_TITLE[tab])'))
  assert.match(sheet, /excelFileName\(`Matched candidates \$\{TAB_TITLE\[tab\]\}`\)/)
  assert.deepEqual([...sheet.matchAll(/header: '([^']+)'/g)].map((match) => match[1]),
    ['Candidate', 'Phone', 'Passport', 'Order', 'Job title', 'Company', 'Source', 'Recruiter', 'Stage', 'Status', 'Matched'])
})

test('the Dashboard Data Bank card uses the live pool total and its chart checks placement eligibility', async () => {
  const dashboard = await read('screens/dashboard/dashboard.tsx')
  assert.match(dashboard, /bankOverviewRows\(candidates, store\.applicationsFor\)/)
  assert.match(dashboard, /const bankRead = useReportData<PoolCounts>\(poolCountsPath\(bankStaff\)[^\n]+\n\s*const bankTotal = bankRead\.data\?\.all \?\? null/)
})
