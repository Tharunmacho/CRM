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
 * The Data Bank's Job Title-wise Resume Summary: a drawer with S.No | Job title | Total resumes, Others and a bold Total, following
 * the list's search and filters; a row lists exactly its candidates (the quoted, exact job title filter); its Excel is the same rows.
 */
const root = fileURLToPath(new URL('../', import.meta.url))
const bundle = await build({
  stdin: { contents: `
    export * from './src/features/candidates/job-title-summary'
    export { JobTitleSummaryTable, SUMMARY_COLUMNS } from './src/features/candidates/components/job-title-summary-drawer'
    export { excelBody } from './src/shared/lib/excel-table'
  `, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  alias: { '@': path.join(root, 'src') },
  external: ['react', 'react-dom', 'react/jsx-runtime', 'react-router-dom', 'lucide-react'],
  loader: { '.css': 'empty' }, logLevel: 'silent',
})
const compiled = { exports: {} }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports)
const {
  summaryRows, exactJobTitle, exactJobTitleFilter, isCurrentRow, summaryQuery, summaryExcel, JOB_TITLE_SUMMARY_PATH, JobTitleSummaryTable, SUMMARY_COLUMNS, excelBody,
} = compiled.exports
const read = (relative) => readFile(new URL(`../src/${relative}`, import.meta.url), 'utf8')

const summary = { rows: [{ title: 'Chef', count: 12 }, { title: 'Electrician', count: 4 }, { title: 'Pastry Chef', count: 4 }], others: 3, total: 23 }

test('the rows: every title in the server order, then Others, then Total; each carries the filter its click sets', () => {
  const rows = summaryRows(summary)
  assert.deepEqual(rows.map((row) => [row.kind, row.title, row.count, row.filter]), [
    ['title', 'Chef', 12, '"Chef"'], ['title', 'Electrician', 4, '"Electrician"'], ['title', 'Pastry Chef', 4, '"Pastry Chef"'],
    ['others', 'Others', 3, '""'], ['total', 'Total', 23, ''],
  ])
  assert.equal(new Set(rows.map((row) => row.key)).size, rows.length)
  // Others and Total are always there, so the table and its Excel keep one shape.
  assert.deepEqual(summaryRows({ rows: [], others: 0, total: 0 }).map((row) => row.kind), ['others', 'total'])
  assert.equal(JOB_TITLE_SUMMARY_PATH, '/candidates/job-title-summary')
})

test('the exact job title filter: a title in double quotes, "" for no title; anything else matches part of the title', () => {
  assert.equal(exactJobTitleFilter('Chef'), '"Chef"')
  assert.equal(exactJobTitle('"Chef"'), 'Chef')
  assert.equal(exactJobTitle('  " Pastry Chef "  '), 'Pastry Chef')
  assert.equal(exactJobTitle('""'), '')
  for (const contains of ['chef', '"chef', 'chef"', '"', '', '  ', undefined]) assert.equal(exactJobTitle(contains), null, String(contains))
  const [chef, , pastry, others, total] = summaryRows(summary)
  assert.equal(isCurrentRow(chef, '"chef"'), true, 'any case')
  assert.equal(isCurrentRow(pastry, '"Chef"'), false)
  assert.equal(isCurrentRow(chef, 'chef'), false, 'a typed "contains" filter names no row')
  assert.equal(isCurrentRow(others, '""'), true)
  assert.equal(isCurrentRow(chef, '""'), false)
  assert.equal(isCurrentRow(total, ''), false)
  assert.equal(isCurrentRow(total, undefined), false)
})

test('search narrows the titles, total and Excel rows together', () => {
  const matches = summaryRows(summary, '  CHEF ')
  assert.deepEqual(matches.map(row => [row.title, row.count]), [['Chef', 12], ['Pastry Chef', 4], ['Total', 16]])
  assert.deepEqual(summaryExcel(matches).rows, [[1, 'Chef', 12], [2, 'Pastry Chef', 4], ['', 'Total', 16]])
  assert.deepEqual(summaryRows(summary, 'welder'), [])
  assert.equal(summaryRows(summary, 'others')[0].filter, '""')
  const html = renderToStaticMarkup(React.createElement(JobTitleSummaryTable, { rows: matches, searchActive: true, onPick() {} }))
  assert.match(html, /<tr class="jts-total">/)
})

test('a category is searchable and shown alongside the exact title', () => {
  const classified = { ...summary, rows: [{ title: 'Chef', count: 12, category: 'Hospitality' }, ...summary.rows.slice(1)] }
  const rows = summaryRows(classified, 'hospitality')
  assert.deepEqual(rows.map(row => [row.title, row.category, row.filter]), [
    ['Chef', 'Hospitality', '"Chef"'], ['Total', undefined, ''],
  ])
  const html = renderToStaticMarkup(React.createElement(JobTitleSummaryTable, { rows, onPick() {} }))
  assert.match(html, />Chef<\/span><small class="jts-category">Hospitality<\/small>/)
  const sheet = summaryExcel(rows)
  assert.deepEqual(sheet.columns, ['S.No', 'Job title', 'Category', 'Total resumes'])
  assert.deepEqual(sheet.rows, [[1, 'Chef', 'Hospitality', 12], ['', 'Total', '', 12]])
})

test('the summary asks with the list\'s own search and filters, including the job title filter and ignoring sort', () => {
  const list = new URLSearchParams({ bank: 'true', bank_context: 'true', q: 'kerala', pool: 'unassigned', skill_mode: 'all', missing_skills: 'false',
    column_filters: JSON.stringify({ job_title: '"Chef"', source: 'Email' }), sort: 'name', direction: 'asc', staff: 'asha' })
  list.append('skills', 'tig welding'); list.append('skills', 'forklift')
  const asked = new URLSearchParams(summaryQuery(list.toString()))
  assert.equal(asked.get('bank_context'), 'true')
  assert.equal(asked.has('sort') || asked.has('direction'), false)
  assert.deepEqual(JSON.parse(asked.get('column_filters')), { job_title: '"Chef"', source: 'Email' })
  assert.deepEqual([asked.get('bank'), asked.get('q'), asked.get('pool'), asked.get('staff'), asked.getAll('skills')], ['true', 'kerala', 'unassigned', 'asha', ['tig welding', 'forklift']])
  const picked = new URLSearchParams(list)
  picked.set('sort', 'added')
  assert.equal(summaryQuery(picked.toString()), summaryQuery(list.toString()))
  picked.set('column_filters', JSON.stringify({ source: 'Email' }))
  assert.notEqual(summaryQuery(picked.toString()), summaryQuery(list.toString()))
})

test('Excel: the rows as on screen, S.No for the titles and Others, the bold Total last without one', () => {
  const sheet = summaryExcel(summaryRows(summary), new Date(2026, 11, 9))
  assert.equal(sheet.fileName, 'Job title summary 2026-12-09.xlsx')
  assert.equal(sheet.sheet, 'Job titles')
  assert.deepEqual(sheet.columns, ['S.No', 'Job title', 'Total resumes'])
  assert.deepEqual(sheet.rows, [[1, 'Chef', 12], [2, 'Electrician', 4], [3, 'Pastry Chef', 4], [4, 'Others', 3], ['', 'Total', 23]])
  // the shared download keeps that S.No (it numbers only a table without one), and the counts stay numbers Excel can add up
  const body = excelBody(sheet)
  assert.deepEqual(body.columns, ['S.No', 'Job title', 'Total resumes'])
  assert.equal(body.boldLastRow, true)
  assert.deepEqual(body.rows.map((row) => row[0]), [1, 2, 3, 4, ''])
  assert.equal(typeof body.rows[0][2], 'number')
})

test('the table: the CRM grid with S.No, the titles as links, Others numbered, Total bold and unnumbered, the current title marked', () => {
  const html = renderToStaticMarkup(React.createElement(JobTitleSummaryTable, { rows: summaryRows(summary), current: '"Electrician"', onPick() {} }))
  assert.match(html, /<table class="db-tbl is-grid is-fit is-bank" aria-label="Job title summary"/)
  assert.deepEqual([...html.matchAll(/<th[^>]*>([^<]*)<\/th>/g)].map((match) => match[1]), ['S.No', 'Job title', 'Total resumes'])
  assert.deepEqual([...html.matchAll(/<td class="db-td-serial tnum">(\d*)<\/td>/g)].map((match) => match[1]), ['1', '2', '3', '4', ''])
  assert.match(html, /<tr class="is-clickable jts-total" tabindex="0">/)
  assert.match(html, /<tr class="is-clickable jts-current" tabindex="0">.*?>Electrician</)
  assert.match(html, /<span class="jts-title is-link" title="List the candidates with exactly this job title">Chef<\/span>/)
  assert.match(html, /<span class="jts-title" title="List the candidates with no job title">Others<\/span>/)
  assert.match(html, /<span class="jts-title">Total<\/span>/)
  assert.match(html, /<span class="jts-count tnum">23<\/span>/)
  // centred like every CRM table; the count column keeps its width so the title takes the rest
  assert.deepEqual(SUMMARY_COLUMNS.map((column) => [column.key, column.align, Boolean(column.fixed)]), [['title', 'center', false], ['count', 'center', true]])
})

test('the drawer follows the Data Bank: its toolbar opens it, a row sets the job title filter, the exact title shows as a chip', async () => {
  const page = await read('screens/candidates/data-bank.tsx')
  assert.match(page, /<Button variant="secondary" className="dbt-summary" icon=\{<ListOrdered aria-hidden="true" \/>\} aria-haspopup="dialog" onClick=\{\(\) => setSummaryOpen\(true\)\}>Job title summary<\/Button>/)
  assert.match(page, /<JobTitleSummaryDrawer open=\{summaryOpen\} query=\{summaryQuery\(filterQuery\)\} version=\{`\$\{refreshToken\}:\$\{reload\.n\}`\} current=\{columnFilters\.job_title\}/)
  assert.match(page, /if \(row\.kind !== 'total'\) setColumnFilters/)
  const drawer = await read('features/candidates/components/job-title-summary-drawer.tsx')
  assert.match(drawer, /<ExcelButton table=\{\(\) => summaryExcel\(rows\)\} disabled=\{total === 0\} \/>/)
  assert.match(drawer, /<Sheet open=\{open\} onClose=\{close\} title="Job title summary"/)
  assert.match(drawer, /type="search"[^\n]*aria-label="Search job titles or categories"/)
  assert.doesNotMatch(drawer, /description="Resumes per job title/)
  const filters = await read('features/candidates/components/data-bank-filters.tsx')
  assert.match(filters, /const exactTitle = exactJobTitle\(filters\.job_title\)/)
  assert.match(filters, /Job title: \{exactTitle \|\| `\$\{OTHERS_LABEL\} \(no job title\)`\}/)
})

test('the look: tokens only (dark mode follows), the table fills the drawer, Total bold on a tint, the phone toolbar keeps the button whole', async () => {
  const css = await read('styles/job-title-summary.css')
  assert.doesNotMatch(css, /#[0-9a-f]{3,8}\b/i)
  assert.match(css, /\.jts \.db-scroll \{ max-height: 100%; \}/)
  assert.match(css, /tr\.jts-total:not\(\.db-xrow\) > td \{ border-top: 2px solid var\(--table-line-strong\); background: var\(--tint-2\); font-weight: 700; \}/)
  assert.match(css, /tr\.jts-current:not\(\.db-xrow\) > td \{ background: color-mix\(in srgb, var\(--primary\) 9%, var\(--bg-card\)\); \}/)
  const top = await read('styles/data-bank-top.css')
  assert.match(top, /\.dbt-toolbar \.dbt-summary \{ flex: none; height: 44px; min-height: 44px; border-radius: 10px; white-space: nowrap; \}/)
  const phone = top.slice(top.indexOf('@media (max-width: 420px)'))
  assert.match(phone.slice(0, phone.indexOf('\n}')), /\.dbt-toolbar \.dbt-summary \{ flex: 1 1 100%; order: 1; \}/)
})
