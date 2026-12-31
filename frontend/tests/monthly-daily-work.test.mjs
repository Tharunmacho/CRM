import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(relative) {
  const source = await readFile(new URL(relative, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}

const w = await load('../src/features/reports/daily-work-model.ts')
const read = (relative) => readFile(new URL(relative, import.meta.url), 'utf8')

const cs = await load('../src/features/reports/client-status-model.ts')

const cand = (over = {}) => ({
  id: 'u1:c1', userId: 'u1', employee: 'Yuvaraj', lastWork: '2026-12-02', lastAt: '2026-12-02T11:00:00+05:30', candidateId: 'c1', applicationId: 'a1',
  clientId: 'k1', client: 'Gulf Builders', name: 'Ravi Kumar', position: 'Welder', passportNo: 'P1234567', contact: '98400 00001', ref: 'Star Agency',
  doc: '', status: 'CV to be forwarded to client', remarks: 'Joining next week', stageNo: 2, travelled: false, ...over,
})
const CURRENT = [
  cand(),
  cand({ id: 'u2:c2', userId: 'u2', employee: 'Srivathsala', candidateId: 'c2', name: 'New Person', passportNo: 'X7654321', status: 'Prescreening', stageNo: 1, remarks: '' }),
  cand({ id: 'u1:c3', candidateId: 'c3', name: 'Third One', status: 'Travelled', stageNo: 13, travelled: true }),
]
const entry = (over = {}) => ({ id: 'custom:1', at: '2026-12-03T15:00:00+05:30', date: '2026-12-03', userId: 'u1', employee: 'Yuvaraj', status: 'Completed', fields: { Work: 'Office accounts', Client: 'ABC Co' }, ...over })
const CUSTOM = [entry(), entry({ id: 'custom:2', userId: 'u2', employee: 'Srivathsala', status: 'Pending', fields: { Note: 'Visa checks' } })]
const F = (over = {}) => ({ ...w.NO_WORK_FILTERS, ...over })
const cur = (filters) => w.filterCurrent(CURRENT, F(filters)).map((r) => r.id)
const cus = (filters) => w.filterCustom(CUSTOM, F(filters)).map((r) => r.id)

test('two tables: Current process with the Task report columns after Employee and Last work, and the Custom report with its own columns', async () => {
  assert.deepEqual([...w.CURRENT_LEAD_COLUMNS, ...cs.CLIENT_STATUS_COLUMNS].map((c) => c.label),
    ['Employee', 'Last work', 'DOC', 'Client', 'Candidate', 'Passport', 'Job title', 'Agency', 'Status', 'Remarks'])
  assert.deepEqual(w.WORK_VIEWS.map((v) => v.label), ['All', 'Current process', 'Custom report', 'Day by day'])
  assert.deepEqual(w.customColumnNames(CUSTOM), ['Work', 'Client', 'Note'])
  const service = await read('../../backend/app/services/daily_work_month.py')
  assert.match(service, /CURRENT_HEADERS = \("S\.No", "Employee", "Last work", "DOC", "Client", "Candidate", "Passport", "Job title", "Agency", "Status", "Remarks"\)/)
  assert.match(service, /CURRENT_SEARCH = \("employee", "name", "position", "passportNo", "contact", "ref", "client", "status", "remarks"\)/)
  assert.match(service, /CUSTOM_STATUSES = \("completed", "pending"\)/)
  assert.doesNotMatch(service, /KIND_FILTERS|WORK_HEADERS/)                 // no event-by-event list any more
})

test('the filters are the server\'s: employee, status (a candidate\'s, or Completed / Pending), search', () => {
  assert.deepEqual(cur({}), ['u1:c1', 'u2:c2', 'u1:c3'])
  assert.deepEqual(cur({ userId: 'u2' }), ['u2:c2'])
  assert.deepEqual(cur({ status: 'prescreening' }), ['u2:c2'])
  assert.deepEqual(cur({ q: '  gulf   BUILDERS ' }), ['u1:c1', 'u2:c2', 'u1:c3'])
  assert.deepEqual(cur({ q: 'x7654321' }), ['u2:c2'])
  assert.deepEqual(cur({ q: 'star agency', userId: 'u1' }), ['u1:c1', 'u1:c3'])
  assert.deepEqual(cus({}), ['custom:1', 'custom:2'])
  assert.deepEqual(cus({ status: 'Pending' }), ['custom:2'])
  assert.deepEqual(cus({ q: 'abc co' }), ['custom:1'])
  assert.deepEqual(cus({ userId: 'u1' }), ['custom:1'])
})

test('Show and Status choose the tables listed', () => {
  assert.ok(w.shows(F(), 'current') && w.shows(F(), 'custom'))
  assert.ok(w.shows(F({ view: 'current' }), 'current') && !w.shows(F({ view: 'current' }), 'custom'))
  assert.ok(!w.shows(F({ view: 'custom' }), 'current') && w.shows(F({ view: 'custom' }), 'custom'))
  assert.ok(!w.shows(F({ status: 'Pending' }), 'current') && w.shows(F({ status: 'Pending' }), 'custom'))
  assert.ok(w.shows(F({ status: 'Prescreening' }), 'current') && !w.shows(F({ status: 'Prescreening' }), 'custom'))
  assert.deepEqual(w.currentStatuses(CURRENT), ['Prescreening', 'CV to be forwarded to client', 'Travelled'])   // stage order, Travelled last
})

test('the count line: candidates in Current process, the Custom report entries and their statuses', () => {
  assert.equal(w.countLine(CURRENT, CUSTOM), 'Current process 3 candidates · Custom report 2 (completed 1, pending 1)')
  assert.equal(w.countLine([CURRENT[0]], []), 'Current process 1 candidate · Custom report 0 (completed 0, pending 0)')
})

test('the period: the 1st of the month to today by default; a month arrow gives that whole month, never past today', () => {
  assert.deepEqual(w.defaultWorkRange('2026-12-28'), { from: '2026-12-01', to: '2026-12-28' })
  assert.deepEqual(w.monthWorkRange('2026-11', '2026-12-28'), { from: '2026-11-01', to: '2026-11-30' })
  assert.deepEqual(w.monthWorkRange('2026-12', '2026-12-28'), { from: '2026-12-01', to: '2026-12-28' })
  assert.deepEqual(w.monthWorkRange('2024-02', '2026-12-28'), { from: '2024-02-01', to: '2024-02-29' })
  assert.equal(w.shiftWorkMonth({ from: '2026-01-15', to: '2026-01-20' }, -1), '2025-12')
  assert.equal(w.shiftWorkMonth({ from: '2026-12-01', to: '2026-12-28' }, 1), '2027-01')
  assert.ok(w.isWorkRange({ from: '2026-12-01', to: '2026-12-01' }))
  assert.ok(!w.isWorkRange({ from: '2026-12-02', to: '2026-12-01' }))
  assert.ok(!w.isWorkRange({ from: '2024-01-01', to: '2026-12-01' }))       // at most a year
  assert.ok(!w.isWorkRange({ from: '', to: '2026-12-01' }))
  assert.equal(w.rangeText({ from: '2026-12-01', to: '2026-12-28' }), '01 Dec 2026 to 28 Dec 2026')
  assert.equal(w.rangeText({ from: '2026-12-05', to: '2026-12-05' }), '05 Dec 2026')
})

test('the cards add up the people listed', () => {
  const t = (taskDays, noWorkDays) => ({ totals: { taskDays, customDays: 1, bothDays: 0, noWorkDays } })
  assert.deepEqual(w.addTotals([t(3, 2), t(1, 0)]), { taskDays: 4, customDays: 2, bothDays: 0, noWorkDays: 2 })
  assert.deepEqual(w.addTotals([]), { taskDays: 0, customDays: 0, bothDays: 0, noWorkDays: 0 })
})

test('the addresses and the Excel request: the period, the filters and the rows in the order the table lists them', () => {
  const range = { from: '2026-12-01', to: '2026-12-28' }
  assert.equal(w.workReportPath(range), '/reports/monthly-statement/work-report?from=2026-12-01&to=2026-12-28')
  assert.equal(w.WORK_EXPORT_PATH, '/reports/monthly-statement/work-report/export.xlsx')
  assert.equal(w.workFileName(range), 'work-report-2026-12-01-to-2026-12-28.xlsx')
  assert.deepEqual(w.workExportBody(range, F({ view: 'custom', userId: 'u1' }), [CURRENT[2], CURRENT[0]], [CUSTOM[1]]),
    { from: '2026-12-01', to: '2026-12-28', userId: 'u1', view: 'custom', status: '', q: '', currentIds: ['u1:c3', 'u1:c1'], customIds: ['custom:2'] })
})

test('the screen: two Task report tables (DataTable, S.No, sortable headings with filters, 100 a page), the filters above them, the server Excel', async () => {
  const screen = await read('../src/features/reports/daily-work.tsx')
  assert.equal(screen.match(/<DataTable compact gridLines sticky maxHeight="72vh" pageSize=\{100\} paginationPosition="top"/g)?.length, 3)
  assert.match(screen, /\[\.\.\.CURRENT_LEAD_COLUMNS, \.\.\.CLIENT_STATUS_COLUMNS\]/)                  // the Task report's own columns
  assert.match(screen, /sortable: true, filterable: CURRENT_FILTERED\.has\(field\)/)
  assert.equal(screen.match(/className="cs-table"/g)?.length, 3)
  assert.match(screen, /Current process \(\{current\.length/)
  assert.match(screen, /Custom report \(\{custom\.length/)
  for (const label of ['From date', 'To date', 'Employee', 'All employees', 'Show', 'Status', 'Search', 'Previous month', 'Next month']) assert.ok(screen.includes(label), label)
  assert.match(screen, /\{admin && <label className="rm-filter">\s*<span>Employee<\/span>/)          // a recruiter sees only their own work
  assert.match(screen, /downloadApiFile\(WORK_EXPORT_PATH, workFileName\(range\), 90_000, workExportBody\(range, filters, currentView\.rows\(\), customView\.rows\(\), daysView\.rows\(\)\)\)/)
  assert.match(screen, /countLine\(current, custom\)/)
  assert.ok(screen.indexOf('aria-label="Custom report"') < screen.indexOf('aria-label="Day by day"'), 'Day by day comes after the Custom report')
  for (const label of ['Days on Tasks', 'Days on Custom report', "'Both'", 'No work days']) assert.ok(screen.includes(label), label)
  assert.doesNotMatch(screen, /FigureDetail|DrilldownDrawer|SerialHead|tfoot|Calls|Work type|wr-kind/)   // no event list, no count grid, no Calls
  assert.match(screen, /max=\{today \|\| undefined\}/)                                                    // no day after today
  const statement = await read('../src/features/reports/monthly-statement.tsx')
  assert.match(statement, /<DailyWorkReport today=\{today\} switcher=\{switcher\} \/>/)                   // its own dates; Attendance and pay keeps its month
})

test('the look uses theme tokens only (dark mode follows); on a phone the two dates share a row', async () => {
  const css = await read('../src/styles/monthly-statement.css')
  const own = css.slice(css.indexOf('Monthly statement > Work report'))
  assert.doesNotMatch(own.replace(/var\(--[a-z0-9-]+, #[0-9a-f]+\)/gi, ''), /#[0-9a-f]{3,6}\b/i)
  assert.doesNotMatch(css, /\.dwk/)
  assert.match(own, /@media \(max-width: 700px\) \{\s*\.wr \.wr-period \{ flex: 1 1 100%; flex-wrap: nowrap; \}/)
})


const day = (over = {}) => ({ id: 'u1:2026-12-05', userId: 'u1', employee: 'Yuvaraj', date: '2026-12-05', workedOn: 'Current process', tasks: 3, custom: 0, ...over })
const DAYS = [
  day(), day({ id: 'u1:2026-12-06', date: '2026-12-06', workedOn: 'Off', tasks: 0 }),
  day({ id: 'u1:2026-12-22', date: '2026-12-22', workedOn: 'No work', tasks: 0 }), day({ id: 'u1:2026-12-08', date: '2026-12-08', workedOn: 'No work', tasks: 0 }),
  day({ id: 'u2:2026-12-05', userId: 'u2', employee: 'Srivathsala', workedOn: 'Custom report', tasks: 0, custom: 2 }),
  day({ id: 'u2:2026-12-08', userId: 'u2', employee: 'Srivathsala', date: '2026-12-08', workedOn: 'Current process and Custom report', custom: 1 }),
]

test('Day by day: the dates someone did not work, by employee, Status (a kind of day) and search, in date order', () => {
  assert.deepEqual(w.filterDays(DAYS, F({ userId: 'u1', q: ' NO  work ' })).map((r) => r.date), ['2026-12-22', '2026-12-08'])
  assert.deepEqual(w.filterDays(DAYS, F({ q: 'srivathsala' })).map((r) => r.id), ['u2:2026-12-05', 'u2:2026-12-08'])
  const kept = (status) => w.filterDays(DAYS, F({ status })).map((r) => r.id)
  assert.deepEqual(kept('Current process days'), ['u1:2026-12-05', 'u2:2026-12-08'])
  assert.deepEqual(kept('Custom report days'), ['u2:2026-12-05', 'u2:2026-12-08'])
  assert.deepEqual(kept('Both'), ['u2:2026-12-08'])
  assert.deepEqual(kept('No work'), ['u1:2026-12-22', 'u1:2026-12-08'])
  assert.deepEqual(kept('Off'), ['u1:2026-12-06'])
  assert.ok(w.shows(F({ status: 'No work' }), 'days') && !w.shows(F({ status: 'No work' }), 'current') && !w.shows(F({ status: 'Off' }), 'custom'))
  assert.deepEqual(w.DAY_STATUSES.map((c) => c.label), ['Current process days', 'Custom report days', 'Both', 'No work', 'Off'])
  assert.deepEqual(w.noWorkDates(DAYS), ['08 Dec', '22 Dec'])                       // oldest first, whatever the order given
  assert.deepEqual(w.noWorkDates([DAYS[0]]), [])
  assert.equal(w.weekday('2026-12-05'), 'Sat')
  assert.equal(w.weekday('nonsense'), '')
  assert.ok(w.shows(F(), 'days') && w.shows(F({ view: 'days' }), 'days') && !w.shows(F({ view: 'current' }), 'days'))
  assert.ok(!w.shows(F({ status: 'Pending' }), 'days') && !w.shows(F({ view: 'days' }), 'current') && !w.shows(F({ view: 'days' }), 'custom'))
  const range = { from: '2026-12-01', to: '2026-12-28' }
  assert.deepEqual(w.workExportBody(range, F(), [], [], [DAYS[2], DAYS[0]]).dayIds, ['u1:2026-12-22', 'u1:2026-12-05'])
})
