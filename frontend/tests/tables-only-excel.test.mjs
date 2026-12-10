import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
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

test('Tasks recruiter cards show work and filter candidates; My day is read-only', async () => {
  const require = createRequire(import.meta.url)
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const { outputFiles } = await require('esbuild').build({
    absWorkingDir: fileURLToPath(new URL('..', import.meta.url)),
    entryPoints: ['src/screens/tasks/daily-staff-board.tsx'], alias: { '@': './src' },
    bundle: true, write: false, packages: 'external', platform: 'node', format: 'cjs',
    tsconfigRaw: { compilerOptions: { jsx: 'react', jsxFactory: 'element' } },
  })
  const buttons = []
  function element(type, props, ...children) {
    if (type === 'button') buttons.push(props)
    return React.createElement(type, props, ...children)
  }
  const module = { exports: {} }
  new Function('require', 'module', 'element', outputFiles[0].text)(require, module, element)
  const people = [{ userId: 'a', name: 'Ana', active: true }, { userId: 'b', name: 'Ben', active: false }]
  const counts = { assigned: 4, untouched: 2, called: 2, moved: 1, remarks: 3, calledAll: 6, movedAll: 5 }
  const work = new Map([['a', counts], ['b', { ...counts, untouched: 4, called: 0, moved: 0, remarks: 0 }]])
  const selected = []
  let cleared = false
  function render(props) {
    buttons.length = 0
    return renderToStaticMarkup(React.createElement(module.exports.WorkBoard, {
      people, work, selected: 'a', onSelect: id => selected.push(id), onClearIdle: () => { cleared = true }, ...props,
    }))
  }
  const html = render({})
  assert.match(html, /<ul class="dwb-cards">/)
  assert.doesNotMatch(html, /<table\b/)
  assert.match(html, /Ben<\/b><small>Inactive<\/small>[\s\S]*Ana<\/b>/)
  assert.match(html, /In progress[\s\S]*4<\/b> assigned[\s\S]*50%[\s\S]*Today[\s\S]*2<\/b> called[\s\S]*1<\/b> stage moved[\s\S]*3<\/b> remarks[\s\S]*Overall[\s\S]*6<\/b> called[\s\S]*5<\/b> stage moved/)
  const cards = buttons.filter(button => button.className.startsWith('dwb-card'))
  assert.deepEqual(cards.map(button => button['aria-pressed']), [false, true])
  cards.forEach(card => card.onClick())
  buttons.find(button => button.className.startsWith('tk-chip')).onClick()
  assert.deepEqual(selected, ['b', 'all', 'all'])
  const idle = render({ idleOnly: true })
  assert.match(idle, /Ben<\/b>/)
  assert.doesNotMatch(idle, /Ana<\/b>/)
  buttons.find(button => button.className.includes('dwb-chip-x')).onClick()
  assert.ok(cleared)
  assert.match(render({ solo: true, people: [people[0]] }), /My day[\s\S]*Ana<\/b>/)
  assert.equal(buttons.length, 0)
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
  const { createRequire } = await import('node:module')
  const require = createRequire(import.meta.url)
  const React = require('react')
  const { renderToStaticMarkup } = require('react-dom/server')
  const ts = require('typescript')
  const unusedUI = new Proxy({}, { get: () => () => null })
  async function load(file, dependencies = {}) {
    const { outputText } = ts.transpileModule(await read(file), { fileName: file, compilerOptions: {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
    } })
    const exports = {}
    new Function('exports', 'require', outputText)(exports, id => dependencies[id]
      ?? (id.startsWith('@/') || id.startsWith('./') ? unusedUI : require(id)))
    return exports
  }

  const companies = [{ id: 'a', clientId: 'client', name: 'Alpha' }, { id: 'b', clientId: 'client', name: 'Beta' },
    { id: 'outside', clientId: 'other', name: 'Other company' }]
  const orders = ['Welder', 'Driver', 'Chef', 'Fitter'].map((title, i) => ({
    id: title, designationId: title, companyId: ['a', 'b', 'b', 'outside'][i], status: 'open',
    createdAt: '2026-01-0' + (i + 1), deadline: '2026-12-15', openings: 3, salary: i * 500, currency: 'INR', country: 'India', city: 'Chennai',
  }))
  const applications = orders.map((order, i) => ({ id: 'app-' + i, orderId: order.id, candidateId: String(i),
    status: i === 1 ? 'closed' : 'active', closureReason: i === 1 ? 'unmapped' : null, currentStage: 2, updatedAt: '2026-01-01T10:00:00' }))
  const store = { agencyTimezone: 'UTC', clients: [{ id: 'client', name: 'Contact', status: 'active' }], companies, orders, applications,
    designation: id => ({ title: id }), company: id => companies.find(company => company.id === id), can: () => false,
    candidate: id => ({ id, name: 'Candidate ' + id, phone: id === '0' ? '1234567' : '', email: id + '@example.test' }), user: () => ({ name: 'Asha R' }) }

  // Feed each table's filtered order into the real view hook and capture the request from its Excel button.
  const tables = [], clicks = [], downloads = []
  const excel = await load('shared/lib/excel-table.ts')
  const api = await load('shared/api/table-excel.ts', { '@/shared/lib/excel-table': excel,
    '@/shared/api/download': { downloadApiFile: (path, name, timeout, body) => downloads.push({ path, name, body }) } })
  const { ExcelButton } = await load('shared/ui/excel-button.tsx', { '@/shared/api/table-excel': api,
    '@/shared/state/crm-store': { useOptionalStore: () => null },
    './primitives': { Button: ({ onClick, disabled }) => { assert.equal(disabled, false); clicks.push(onClick); return null } } })
  const { useTableView } = await load('shared/ui/table.tsx')
  const { default: Page } = await load('screens/clients/client-detail.tsx', {
    'react-router-dom': { useParams: () => ({ id: 'client' }), useNavigate: () => () => {}, Link: () => null },
    '@/shared/state/crm-store': { useStore: () => store }, '@/features/master-data/use-workspace-ready': { useWorkspaceReady: () => ({ ready: true }) },
    '@/features/daily-report/use-agency-today': { useAgencyToday: () => '2026-12-01' }, '@/shared/lib/excel-table': excel,
    '@/features/jobs/order-counts': await load('features/jobs/order-counts.ts'), '@/features/jobs/order-meta': await load('features/jobs/order-meta.ts'),
    '@/shared/workflow/stages': await load('shared/workflow/stages.ts'), '@/shared/lib/format': await load('shared/lib/format.ts'),
    '@/shared/ui/display': { Panel: ({ children }) => children, PanelHeader: ({ action }) => action, StatusPill: () => null },
    '@/shared/ui/excel-button': { ExcelButton }, '@/shared/ui/table': { useTableView, DataTable: props => { tables.push(props); return null } },
  })
  renderToStaticMarkup(React.createElement(Page))
  assert.equal(clicks.length, 2)
  const [jobs, candidates] = tables
  assert.deepEqual(jobs.columns.filter(c => !c.actions).map(c => c.header),
    ['Job', 'Location', 'Salary', 'Openings', 'Number of profiles', 'Matched', 'Selected', 'Deadline', 'Status'])
  assert.deepEqual(candidates.columns.filter(c => !c.actions).map(c => c.header), ['Candidate', 'Job', 'Stage', 'Recruiter', 'Updated', 'Status'])
  assert.deepEqual(jobs.rows.map(row => row.title), ['Chef', 'Driver', 'Welder'])
  assert.deepEqual(candidates.rows.map(row => row.title), ['Chef', 'Welder', 'Driver'])

  const contact = candidates.columns.find(column => column.key === 'candidate')
  assert.match(renderToStaticMarkup(contact.render(candidates.rows[2])), />1@example\.test</)
  assert.match(renderToStaticMarkup(contact.render(candidates.rows[1])), />1234567</)

  // Both tables have three rows. Give them different filtered orders before downloading.
  jobs.onView([jobs.rows[2], jobs.rows[0]])
  candidates.onView([candidates.rows[2], candidates.rows[1]])
  for (const click of clicks) click()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(downloads.length, 2)
  for (const { path, name, body } of downloads) {
    assert.equal(path, '/exports/table')
    assert.equal(name, body.fileName)
    assert.match(name, /\.xlsx$/)
  }
  const [jobSheet, candidateSheet] = downloads.map(download => download.body)
  assert.equal(jobSheet.sheet, 'Jobs')
  assert.deepEqual(jobSheet.columns, ['S.No', 'Job', 'Company', 'Location', 'Salary (per month)', 'Currency', 'Openings', 'Filled', 'Number of profiles', 'Matched', 'Selected', 'Deadline', 'Status'])
  assert.deepEqual(jobSheet.rows, [
    [1, 'Welder', 'Alpha', 'India, Chennai', 0, 'INR', 3, 0, 1, 1, 0, '15 Dec 2026', 'Open'],
    [2, 'Chef', 'Beta', 'India, Chennai', 1000, 'INR', 3, 0, 1, 1, 0, '15 Dec 2026', 'Open'],
  ])
  assert.equal(candidateSheet.sheet, 'Candidates')
  assert.deepEqual(candidateSheet.columns, ['S.No', 'Candidate', 'Phone', 'Email (when no phone)', 'Job', 'Company', 'Stage', 'Recruiter', 'Updated', 'Status'])
  assert.deepEqual(candidateSheet.rows, [
    [1, 'Candidate 1', '', '1@example.test', 'Driver', 'Beta', 'Removed from this job', 'Asha R', '1 Jan 2026, 10:00', 'Closed'],
    [2, 'Candidate 0', '1234567', '', 'Welder', 'Alpha', '2. Forwarded to client', 'Asha R', '1 Jan 2026, 10:00', 'Active'],
  ])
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
  assert.deepEqual(drillHeads, ["drillWhenHeading(metric)", "'Name'", "'Passport No'", "'Ref'", "'Recruiter'", "'Client'", "'Job'", "'Status'", "'Detail'"])
  const screenHeads = [...drill.slice(drill.indexOf('<thead>'), drill.indexOf('</thead>')).matchAll(/scope="col">([^<{]+)</g)].map(m => m[1])
  assert.deepEqual(screenHeads, drillHeads.slice(1).map(head => head.slice(1, -1)))
  assert.match(drill, /\.\.\.\(grouped \? \[\{ header: 'Status'/) // Status only where the drawer shows it
  assert.match(drill, /\.\.\.\(taskCandidate \? \[\s*\{ header: 'Passport No'.*row\.passportNo \},\s*\{ header: 'Ref'.*row\.ref \}/)
  assert.match(drill, /taskCandidate && <><th scope="col">Passport No<\/th><th scope="col">Ref<\/th>/)
  assert.match(drill, /\.\.\.\(!taskCandidate \? \[\{ header: 'Detail'/)
  assert.match(drill, /!taskCandidate && <th scope="col">Detail<\/th>/)
  const fees = await read('features/reports/fee-collections.tsx')
  const feeHeads = [...fees.slice(fees.indexOf('const FEE_COLUMNS'), fees.indexOf('export function FeeCollectionsReport')).matchAll(/header: '([^']+)'/g)].map(m => m[1])
  assert.deepEqual(feeHeads, ['Candidate', 'Invoice', 'Service fee', 'GST', 'Agreed total', 'Invoiced', 'Received', 'Balance', 'Payment status'])
  const feeScreenHeads = [...fees.matchAll(/<th>([^<]+)<\/th>/g)].map(m => m[1])
  assert.deepEqual(feeScreenHeads, ['Candidate', 'Invoice', 'Service fee', 'Agreed total', 'Received', 'Balance', 'Payment status'])
  for (const head of ['GST', 'Invoiced']) assert.match(fees, new RegExp(`<th className="fc-low">${head}</th>`)) // numeric headings appear both on screen and in the file
})
