import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

/**
 * Record lists keep their table layout and scroll locally on phones. Excel uses the displayed columns, filters and order
 * across every page of matching records.
 */
const read = (path) => readFile(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('Clients and Agencies are tables only: the card layout, its switch and its saved choice are gone', async () => {
  const screen = await read('screens/clients/clients.tsx')
  for (const gone of ['RecordCard', "'cards'", 'LAYOUT_KEY', 'readLayout', 'LayoutGrid', 'Table2']) assert.ok(!screen.includes(gone), gone)
  const parts = await read('features/clients/components/parts.tsx')
  for (const gone of ['useSavedView', 'ViewToggle', 'cl-view', "'cards'"]) assert.ok(!parts.includes(gone), gone)
  assert.doesNotMatch(await read('styles/clients.css'), /\.cl-view/)
  assert.doesNotMatch(await read('styles/clients-simple.css'), /\.cs-staff \{|\.cs-staff-label/) // the card's recruiter strip
})

test('the Staff directory is a table only: no cards, no list/cards switch', async () => {
  const parts = await read('features/staff-directory/components.tsx')
  for (const gone of ['DirectoryCards', 'ViewToggle', 'DirectoryView', 'staff-view-toggle', 'staff-cards', 'crm-staff-view']) assert.ok(!parts.includes(gone), gone)
  const screen = await read('screens/staff/staff-directory.tsx')
  assert.match(screen, /<DirectoryTable employees=\{rows\}/)
  assert.ok(!screen.includes('DirectoryCards'))
})

test('Attendance requests are a table: every action of the old cards stays, the Actions column only where something waits on you', async () => {
  const requests = await read('features/attendance/components/attendance-requests.tsx')
  assert.match(requests, /<DataTable compact\b[^>]*\brows=\{rows\} columns=\{columns\}/)
  for (const action of ["'nominate'", "'decline_cover'", "'accept_cover'", "'reject'", "'approve'"]) assert.ok(requests.includes(`onDecision(request, ${action})`), action)
  assert.match(requests, /withActions: all\.some\(canAct\)/) // the column does not come and go with the filter
  assert.ok(!requests.includes('RequestCard') && !requests.includes('att-req-grid'))
  const css = await read('features/attendance/attendance-workspace.css')
  assert.doesNotMatch(css, /\.att-req-grid|\.att-req \{|\.att-req > footer/)
})

test('the recruiters board of the Tasks page is a compact table; a row picks that recruiter, as the card did', async () => {
  const board = await read('screens/tasks/daily-staff-board.tsx')
  assert.match(board, /<DataTable compact\b[^>]*\bpageSize=\{50\} rows=\{shown\} columns=\{columns\} rowKey=\{\(person\) => person\.userId\}/)
  assert.match(board, /onRowClick=\{solo \? undefined : \(person\) => onSelect\(selected === person\.userId \? 'all' : person\.userId\)\}/)
  assert.ok(!board.includes('WorkCard'))
})

test('the emails turned into candidates are a server-paged table; the WhatsApp list pages through the shared table', async () => {
  const log = await read('features/inbox/ingested-log.tsx')
  assert.match(log, /<DataTable/)
  assert.match(log, /server=\{/)
  assert.ok(!log.includes('ig-rows') && !log.includes('ig-paging'))
  const whatsapp = await read('screens/inbox/whatsapp.tsx')
  assert.match(whatsapp, /server=\{data\.total > 0 \? \{ page: data\.page - 1, total: data\.total, onPageChange: \(next\) => setPage\(next \+ 1\) \} : undefined\}/)
  assert.match(whatsapp, /if \(page > lastPage\) \{\s+setPage\(current => current === page \? lastPage : current\)\s+return/)
  assert.ok(!whatsapp.includes('wa-pager'))
  assert.doesNotMatch(await read('styles/inbox-v2.css'), /\.wa-pager/)
})

test('every table on these screens has an Excel download of what it shows', async () => {
  const downloads = {
    'screens/clients/clients.tsx': [/dataTableExcel\(excelFileName\('Clients'\)/, /dataTableExcel\(excelFileName\('Agencies'\)/],
    'screens/staff/staff-directory.tsx': [/<ExcelButton size="sm" disabled=\{!rows\.length\} table=\{\(\) => dataTableExcel\(excelFileName\('Recruiter directory'\)/],
    'screens/users/users.tsx': [/dataTableExcel\(excelFileName\('Team directory'\)/, /shown\.rows\(/],
    'screens/users/connected-intake-accounts.tsx': [/dataTableExcel\(excelFileName\('Connected accounts'\), columns, accounts\)/],
    'screens/tasks/tasks.tsx': [/<ExcelButton disabled=\{!rows\.length\} table=\{taskExcel\} \/>/],
    'features/attendance/components/attendance-overview.tsx': [/excelFileName\(`Attendance overview \$\{title\}`\)/],
    'features/attendance/components/attendance-presence.tsx': [/excelFileName\(`Daily attendance \$\{date\}`\)/],
    'features/attendance/components/attendance-requests.tsx': [/dataTableExcel\(excelFileName\(fileName\), columns, rows\)/],
    'features/daily-report/drilldown-drawer.tsx': [/<ExcelButton size="sm" disabled=\{loading \|\| !data\.total\} table=\{drillExcel\} \/>/],
    'features/reports/fee-collections.tsx': [/<ExcelButton disabled=\{!data\?\.total \|\| search\.trim\(\) !== query\} table=\{feeExcel\} \/>/],
  }
  for (const [file, patterns] of Object.entries(downloads)) {
    const source = await read(file)
    for (const pattern of patterns) assert.match(source, pattern, file)
  }
  const records = await read('features/attendance/components/attendance-records.tsx')
  for (const name of ['daily record', "'Shift plan'", "'Work timings'", "'Special days'", "'Attendance changes'"]) assert.ok(records.includes(name), name)
  assert.ok(!(await read('screens/users/users.tsx')).includes('.csv'), 'the team list is Excel now, not CSV')
})

test('a list the server pages is downloaded whole: every page with the same search and filters, at the most rows the server gives at once', async () => {
  const whatsapp = await read('screens/inbox/whatsapp.tsx')
  assert.match(whatsapp, /await collectPages\(async \(index\) => \{[^}]*inboxPath\(query, status, index \+ 1, EXCEL_PAGE\)/)
  const log = await read('features/inbox/ingested-log.tsx')
  assert.match(log, /await collectPages\(async \(index\) =>/)
  const drill = await read('features/daily-report/drilldown-drawer.tsx')
  assert.match(drill, /dailyReportApi\.drilldown\(chosen, \{ from, to, staff, client, all \}, index, EXCEL_PAGE\)/)
  assert.match(drill, /const EXCEL_PAGE = 100/)
  const fees = await read('features/reports/fee-collections.tsx')
  assert.match(fees, /api\.get<FeeCollections>\(feePath\(query, status, EXCEL_PAGE, index \* EXCEL_PAGE\)\)/)
  assert.match(fees, /const EXCEL_PAGE = 100/) // the finance summary gives at most 100 rows a request
  assert.match(fees, /\{ keyOf: rowKey \}/)
  assert.match(fees, /if \(offset > lastOffset\) setOffset\(current => current === offset \? lastOffset : current\)/)
  const history = await read('features/daily-report/submission-panels.tsx')
  assert.match(history, /dailyReportApi\.history\(\{ from, to, staff, client, all \}, index, EXCEL_PAGE\)/)
  assert.match(history, /const EXCEL_PAGE = 100/) // the history endpoint gives at most 100 a request too
  assert.match(history, /<ExcelButton size="sm" disabled=\{loading \|\| !data\.total\} table=\{historyExcel\} \/>/)
})

test('client detail exports the same candidate rows and all visible data columns for each job', async () => {
  const detail = await read('screens/clients/client-detail.tsx')
  const columns = detail.slice(detail.indexOf('const candidateExcel'), detail.indexOf('], rows)'))
  assert.deepEqual([...columns.matchAll(/header: '([^']+)'/g)].map(match => match[1]),
    ['Candidate', 'Stage', 'Recruiter', 'Updated', 'Status'])
  assert.match(detail, /<ExcelButton size="sm" table=\{candidateExcel\}/)
  assert.match(detail, /rows\.map\(\(\{ application, candidate \}, index\)/)
})

test('report workbooks send each displayed table order across all pages', async () => {
  const views = await read('features/reports/report-views.tsx')
  assert.deepEqual([...views.matchAll(/<RTable field="([^"]+)"/g)].map(match => match[1]),
    ['pipeline', 'staff', 'sources', 'accounts', 'orders', 'rejections', 'advances', 'advanceMonths'])
  assert.match(views, /orders\?\.set\(field, \(\) => view\.rows\(\)\.map\(rowKey\)\)/)
  assert.match(views, /onView=\{view\.onView\}/)
  assert.match(await read('shared/ui/table.tsx'), /onView\?\.\(sorted\)/)
  assert.match(await read('screens/reports/other-reports.tsx'), /await downloadReport\(report, format, query, order\)/)
  assert.match(await read('features/reports/report-api.ts'), /export\.xlsx\?\$\{query\}`, name, 90_000, order\)/)
})

test('the submitted-reports file has the list\'s columns with the whole note and every figure; a report\'s figures download as they show', async () => {
  const panels = await read('features/daily-report/submission-panels.tsx')
  const heads = [...panels.slice(panels.indexOf('function historyColumns'), panels.indexOf('export function SubmissionPanel')).matchAll(/header: '([^']+)'/g)].map(m => m[1])
  assert.deepEqual(heads, ['Day', 'Name', 'Submitted', 'Note', 'Key figures'])
  assert.match(panels, /figuresLine\(row\.figures, DAILY_ORDER\.length\)/) // not cut to four, as the row on screen is
  assert.match(panels, /\{ header: 'Note', value: row => \(row\.note \?\? ''\)\.trim\(\) \}/) // not the 90-letter excerpt
  const figures = [...panels.slice(panels.indexOf('const figuresExcel'), panels.indexOf('const footer = row')).matchAll(/header: '([^']+)'/g)].map(m => m[1])
  assert.deepEqual(figures, ['Figure', 'Submitted', 'Now'])
  assert.match(panels, /<div className="dr-drill-foot is-end"><ExcelButton size="sm" table=\{figuresExcel\} \/><\/div>/)
  assert.match(await read('styles/daily-report.css'), /\.dr-drill-foot\.is-end \{ justify-content: flex-end; \}/)
})

test('the drill-down and fee files have the columns on screen (S.No is added by the download; the Manage link is not a column)', async () => {
  const drill = await read('features/daily-report/drilldown-drawer.tsx')
  const drillHeads = [...drill.slice(drill.indexOf('function drillColumns'), drill.indexOf('/** The shortest time')).matchAll(/header: ('[^']+'|drillWhenHeading\(metric\))/g)].map(m => m[1])
  assert.deepEqual(drillHeads, ["drillWhenHeading(metric)", "'Name'", "'Recruiter'", "'Client'", "'Job'", "'Status'", "'Detail'"])
  assert.match(drill, /\.\.\.\(grouped \? \[\{ header: 'Status'/) // Status only where the drawer shows it
  const fees = await read('features/reports/fee-collections.tsx')
  const feeHeads = [...fees.slice(fees.indexOf('const FEE_COLUMNS'), fees.indexOf('export function FeeCollectionsReport')).matchAll(/header: '([^']+)'/g)].map(m => m[1])
  assert.deepEqual(feeHeads, ['Candidate', 'Invoice', 'Service fee', 'GST', 'Agreed total', 'Invoiced', 'Received', 'Balance', 'Payment status'])
  const screenHeads = [...fees.matchAll(/<th>([^<]+)<\/th>/g)].map(m => m[1])
  assert.deepEqual(screenHeads, ['Candidate', 'Invoice', 'Service fee', 'Agreed total', 'Received', 'Balance', 'Payment status'])
  for (const head of ['GST', 'Invoiced']) assert.match(fees, new RegExp(`<th className="fc-low">${head}</th>`)) // numeric headings appear both on screen and in the file
})
