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

const row = (over = {}) => ({
  id: 'x', at: '2026-12-01T10:00:00+05:30', date: '2026-12-01', time: '10:00', userId: 'u1', employee: 'Yuvaraj', work: 'Stage completed', group: 'tasks',
  candidateId: 'c1', candidate: 'Ravi Kumar', passport: 'P1234567', jobTitle: 'Welder', client: 'Gulf Builders', stage: 'Forwarded to client',
  status: 'Forwarded', remarks: '', ...over,
})
const ROWS = [
  row({ id: 'a' }),
  row({ id: 'b', work: 'Remark', status: '', remarks: 'Joining next week' }),
  row({ id: 'c', work: 'Candidate added', userId: 'u2', employee: 'Srivathsala', candidate: 'New Person', status: '', remarks: 'Phone: 91000' }),
  row({ id: 'd', work: 'Custom report', group: 'custom', candidate: '', passport: '', client: 'ABC Co', stage: '', status: 'Completed', remarks: 'Work: Office accounts' }),
  row({ id: 'e', work: 'Custom report', group: 'custom', candidate: '', passport: '', client: '', stage: '', status: 'Pending', remarks: 'Note: Visa checks' }),
]
const F = (over = {}) => ({ ...w.NO_WORK_FILTERS, ...over })
const ids = (filters) => w.filterWorkRows(ROWS, F(filters)).map((r) => r.id)

test('one list, the Task report columns: S.No (the table adds it), Date, Time, Employee, Work, Candidate ... Remarks; no Calls', () => {
  assert.deepEqual(w.WORK_COLUMNS.map((c) => c.label), ['Date', 'Time', 'Employee', 'Work', 'Candidate', 'Passport', 'Job title', 'Client', 'Stage', 'Status', 'Remarks'])
  assert.ok(!w.WORK_TYPES.some((t) => /call/i.test(t.label)))
})

test('the filters are the server\'s: employee, work type (a group or one kind), Custom report status, search', () => {
  assert.deepEqual(ids({}), ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(ids({ userId: 'u2' }), ['c'])
  assert.deepEqual(ids({ kind: 'tasks' }), ['a', 'b', 'c'])
  assert.deepEqual(ids({ kind: 'custom' }), ['d', 'e'])
  assert.deepEqual(ids({ kind: 'stage' }), ['a'])
  assert.deepEqual(ids({ kind: 'remark' }), ['b'])
  assert.deepEqual(ids({ kind: 'added' }), ['c'])
  assert.deepEqual(ids({ status: 'pending' }), ['e'])
  assert.deepEqual(ids({ status: 'completed' }), ['d'])           // only Custom report entries have a status to filter on
  assert.deepEqual(ids({ q: '  abc   CO ' }), ['d'])
  assert.deepEqual(ids({ q: 'p1234567' }), ['a', 'b', 'c'])
  assert.deepEqual(ids({ q: 'visa', kind: 'custom' }), ['e'])
})

test('the server filters with the same words (so the Excel file holds the rows the screen lists)', async () => {
  const service = await read('../../backend/app/services/daily_work_month.py')
  assert.match(service, /KIND_FILTERS = \{"tasks": None, "custom": "Custom report", "stage": "Stage completed", "remark": "Remark", "added": "Candidate added"\}/)
  assert.match(service, /SEARCH_FIELDS = \("employee", "candidate", "passport", "jobTitle", "client", "stage", "status", "remarks"\)/)
  assert.match(service, /WORK_HEADERS = \("S\.No", "Date", "Time", "Employee", "Work", "Candidate", "Passport", "Job title", "Client", "Stage", "Status", "Remarks"\)/)
  for (const type of w.WORK_TYPES.filter((t) => t.value && t.value !== 'tasks')) assert.ok(service.includes(`"${type.value}": "${type.label}"`), type.value)
})

test('the count line: items, each Tasks kind, the Custom report entries and their statuses', () => {
  assert.deepEqual(w.workCounts(ROWS), { items: 5, stages: 1, remarks: 1, added: 1, custom: 2, customCompleted: 1, customPending: 1 })
  assert.equal(w.countLine(ROWS), '5 items · Stages completed 1 · Remarks 1 · Candidates added 1 · Custom report 2 (completed 1, pending 1)')
  assert.match(w.countLine([ROWS[0]]), /^1 item · /)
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
  assert.deepEqual(w.workExportBody(range, F({ kind: 'custom' }), [ROWS[4], ROWS[3]]),
    { from: '2026-12-01', to: '2026-12-28', userId: null, kind: 'custom', status: '', q: '', ids: ['e', 'd'] })
})

test('the screen: the Task report table (DataTable, S.No, sortable headings with filters, 100 a page), the filters above it, the server Excel', async () => {
  const screen = await read('../src/features/reports/daily-work.tsx')
  assert.match(screen, /<DataTable compact gridLines sticky maxHeight="72vh" pageSize=\{100\} paginationPosition="top"/)
  assert.match(screen, /sortable: true, filterable: FILTERED\.has\(key\)/)
  assert.match(screen, /className="cs-table"/)
  for (const label of ['From date', 'To date', 'Employee', 'All employees', 'Work type', 'Status', 'Search', 'Previous month', 'Next month']) assert.ok(screen.includes(label), label)
  assert.match(screen, /\{admin && <label className="rm-filter">\s*<span>Employee<\/span>/)          // a recruiter sees only their own work
  assert.match(screen, /downloadApiFile\(WORK_EXPORT_PATH, workFileName\(range\), 90_000, workExportBody\(range, filters, view\.rows\(\)\)\)/)
  assert.match(screen, /countLine\(shown\)/)
  for (const label of ['Days on Tasks', 'Days on Custom report', "'Both'", 'No work days']) assert.ok(screen.includes(label), label)
  assert.doesNotMatch(screen, /FigureDetail|DrilldownDrawer|SerialHead|tfoot|Calls/)                    // no count grid, no drill card, no Calls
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
