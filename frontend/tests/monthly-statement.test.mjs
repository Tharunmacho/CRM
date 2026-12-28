import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(relative) {
  const source = await readFile(new URL(relative, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}

const m = await load('../src/features/reports/monthly-statement-model.ts')
const tabs = await load('../src/features/reports/report-tabs.ts')
const read = (relative) => readFile(new URL(relative, import.meta.url), 'utf8')
const q = (text) => new URLSearchParams(text)

const person = (over = {}) => ({
  userId: 'u1', name: 'Asha Test', role: 'Recruiter', active: true, trackedFrom: '2026-11-02', notes: [],
  attendance: { workingDays: 25, presentDays: 21, lateDays: 3, absentDays: 2, paidLeaveDays: 1, unpaidLeaveDays: 1, offDays: 4, missedCheckOuts: 1, workedMinutes: 9930, unpaidMinutes: 1530, openDays: 0 },
  pay: { calendarDays: 30, shortMinutes: 90, shortDays: 0.19, daysToDeduct: 3.19, payableDays: 26.81 },
  ...over,
})

test('the month opens on the previous month during the first five days, and on the current month after that', () => {
  assert.equal(m.defaultStatementMonth('2026-12-01'), '2026-11')
  assert.equal(m.defaultStatementMonth('2026-12-05'), '2026-11')
  assert.equal(m.defaultStatementMonth('2026-12-06'), '2026-12')
  assert.equal(m.defaultStatementMonth('2026-11-30'), '2026-11')
  assert.equal(m.defaultStatementMonth('2027-01-03'), '2026-12')   // across the year
  assert.equal(m.defaultStatementMonth('2026-03-02'), '2026-02')
})

test('a month is only taken when it is a real one in range', () => {
  for (const good of ['2026-11', '2000-01', '2100-12']) assert.equal(m.isStatementMonth(good), true, good)
  for (const bad of ['', '2026-13', '2026-00', '1999-12', '2101-01', '2026-1', '26-11', '2026-11-01']) assert.equal(m.isStatementMonth(bad), false, bad)
  assert.equal(m.shiftMonth('2026-01', -1), '2025-12')
  assert.equal(m.shiftMonth('2026-12', 1), '2027-01')
})

test('days show without trailing zeros and hours show as h:mm', () => {
  assert.equal(m.daysText(3), '3')
  assert.equal(m.daysText(3.19), '3.19')
  assert.equal(m.daysText(0.5), '0.5')
  assert.equal(m.daysText(26.810000001), '26.81')
  assert.equal(m.daysText(Number.NaN), '0')
  assert.equal(m.hoursText(9930), '165:30')
  assert.equal(m.hoursText(5), '0:05')
  assert.equal(m.hoursText(-4), '0:00')
})

test('the address and file name of a month, with the month as the server reads it (year and month numbers)', () => {
  assert.equal(m.statementPath('2026-11'), '/reports/monthly-statement?year=2026&month=11&attendance_only=true')
  assert.equal(m.statementPath('2026-01'), '/reports/monthly-statement?year=2026&month=1&attendance_only=true')
  assert.equal(m.statementExportPath('2026-11'), '/reports/monthly-statement/export?year=2026&month=11&attendance_only=true')
  assert.equal(m.statementFileName('2026-11'), 'monthly-statement-2026-11.xlsx')
})

test('the statement is attendance and pay only (no Client status view), and the Custom Reports work follows the payable days', () => {
  assert.equal(m.STATEMENT_VIEWS, undefined)
  const keys = m.PAY_COLUMNS.map((column) => column.key)
  assert.equal(new Set(keys).size, keys.length)
  for (const column of m.PAY_COLUMNS) assert.ok(column.label && column.title && column.width > 0, column.key)
  const payable = keys.indexOf('payable')
  assert.deepEqual(keys.slice(payable - 1, payable + 1), ['deduct', 'payable'])
  assert.ok(m.PAY_COLUMNS.slice(payable - 1, payable + 1).every((column) => column.strong))
  assert.deepEqual(keys.slice(payable + 1), ['customDays', 'customMissed', 'customDone', 'customPending'])
  assert.deepEqual(m.PAY_COLUMNS.slice(payable + 1).map((column) => column.label), ['Custom report days', 'Days missed', 'Entries done', 'Entries pending'])
})

test('the Custom Reports columns read the server figures, warn on missed days and pending entries, and show a dash for an older server', () => {
  const work = { daysWithEntries: 18, daysMissed: 2, entries: 40, completed: 35, pending: 5 }
  const cell = (key, p) => m.PAY_COLUMNS.find((column) => column.key === key).text(p)
  const warns = (key, p) => !!m.PAY_COLUMNS.find((column) => column.key === key).warn?.(p)
  const p = person({ customReport: work })
  assert.deepEqual(['customDays', 'customMissed', 'customDone', 'customPending'].map((key) => cell(key, p)), ['18', '2', '35', '5'])
  assert.equal(warns('customMissed', p), true)
  assert.equal(warns('customPending', p), true)
  assert.equal(warns('customDays', p), false)
  const clean = person({ customReport: { ...work, daysMissed: 0, pending: 0 } })
  assert.equal(warns('customMissed', clean), false)
  assert.equal(warns('customPending', clean), false)
  for (const key of ['customDays', 'customMissed', 'customDone', 'customPending']) {
    assert.equal(cell(key, person()), '–', key)
    assert.equal(warns(key, person()), false, key)
  }
})

test('the table fits a 1366px laptop without sideways scroll: the fixed column widths leave room for the name', () => {
  const available = 1366 - 280 - 2 * 32 - 2   // window, the widest sidebar, the page's side gutters, the panel frame
  const total = m.PAY_COLUMNS.reduce((sum, column) => sum + column.width, 0)
  const serialAndName = 56 + 144               // SERIAL_WIDTH and the 9rem Employee column
  assert.ok(available - total >= serialAndName, `${total}px of columns leaves ${available - total}px for S.No and the name`)
  for (const column of m.PAY_COLUMNS) assert.ok(column.width >= 42 && column.width <= 72, `${column.key}: ${column.width}px`)
})

test('the cells read the figures as the server sent them', () => {
  const cell = (key, p = person()) => m.PAY_COLUMNS.find((column) => column.key === key).text(p)
  assert.equal(cell('workingDays'), '25')
  assert.equal(cell('present'), '21')
  assert.equal(cell('hours'), '165:30')
  assert.equal(cell('short'), '1:30')
  assert.equal(cell('deduct'), '3.19')
  assert.equal(cell('payable'), '26.81')
})

test('amber marks what costs something: absence, lateness, and deductions', () => {
  const warns = (key, p) => !!m.PAY_COLUMNS.find((column) => column.key === key).warn?.(p)
  assert.equal(warns('absent', person()), true)
  assert.equal(warns('absent', person({ attendance: { ...person().attendance, absentDays: 0 } })), false)
  assert.equal(warns('deduct', person({ pay: { ...person().pay, daysToDeduct: 0 } })), false)
  assert.equal(warns('payable', person()), false)
})

test('the cards add up the people', () => {
  const second = person({ userId: 'u2', pay: { ...person().pay, daysToDeduct: 0.06 }, attendance: { ...person().attendance, lateDays: 0 },
    customReport: { daysWithEntries: 10, daysMissed: 3, entries: 12, completed: 9, pending: 3 } })
  assert.deepEqual(m.statementTotals([person(), second]), { people: 2, daysToDeduct: 3.25, lateDays: 3, customDaysMissed: 3 })
  assert.deepEqual(m.statementTotals([]), { people: 0, daysToDeduct: 0, lateDays: 0, customDaysMissed: 0 })
})

test('the Monthly statement tab follows the Client tracker and only an Admin or MD is offered it', () => {
  const base = tabs.pageTabs(true)
  assert.deepEqual(tabs.withStatementTab(base, false).map((tab) => tab.key), ['daily', 'lead', 'todo', 'custom', 'attendance', 'tracker'])
  assert.deepEqual(tabs.withStatementTab(base, true).map((tab) => tab.key), ['daily', 'lead', 'todo', 'custom', 'attendance', 'tracker', 'statement'])
  assert.equal(tabs.withStatementTab(base, true).at(-1).label, 'Monthly statement')
  assert.equal(tabs.pageTabFromParams(q('tab=statement'), false, false, true), 'statement')
  assert.equal(tabs.pageTabFromParams(q('tab=statement'), false, false, false), 'daily')   // a recruiter who types the address
  assert.equal(tabs.pageTabFromParams(q('tab=statement'), true), 'daily')                   // the older call shape never grants it
  assert.equal(tabs.paramsForPageTab(q('from=2026-11-02&staff=abc'), 'statement').toString(), 'tab=statement')
})

test('the Reports page wires the tab for the Admin and the MD only, and the screen draws period controls without explanatory captions', async () => {
  const page = await read('../src/screens/reports/reports.tsx')
  assert.ok(page.includes('isAdminLevel(store.me.role)'))
  assert.ok(page.includes('withStatementTab(pageTabs(accounts), statement)'))
  assert.ok(page.includes("tab === 'statement' ? <MonthlyStatementReport />"))
  const screen = await read('../src/features/reports/monthly-statement.tsx')
  assert.ok(screen.includes('defaultStatementMonth(today)'))
  assert.ok(screen.includes('statementExportPath(month)'))
  assert.doesNotMatch(screen, /data\.definitions\.map|person\.notes\.map/)
  assert.match(screen, /From date/)
  assert.match(screen, /To date/)
  assert.doesNotMatch(screen, /Monthly salary|Per-day amount|Payable salary/)   // salary lives only in the Excel file: no amount on screen
  assert.doesNotMatch(screen, /ClientStatusReport|STATEMENT_VIEWS|candidate-activity/)  // Client status moved to the Task report
  assert.match(screen, /Custom report days missed/)
})

test('the screen and the server agree on the address, and the server limits it to an Admin or MD', async () => {
  const router = await read('../../backend/app/api/routers/monthly_statement.py')
  assert.ok(router.includes('prefix="/api/reports/monthly-statement"'))
  assert.equal([...router.matchAll(/require_admin_level\(\)/g)].length, 2)       // the screen's read and the Excel
  assert.ok(router.includes('@router.get("/export")'))
  const main = await read('../../backend/app/main.py')
  assert.ok(main.indexOf('monthly_statement_router.router') < main.indexOf('app.include_router(reports.router)'))   // before /{report}/export
})

test('the month stepper is not squeezed into the shared 196px filter column (its next arrow sat under the From date)', async () => {
  const css = await read('../src/styles/monthly-statement.css')
  assert.match(css, /\.ms \.rm-filters > \.rm-filter \{ width: auto; \}/)
  assert.match(css, /form\.rm-stepper > label \{ display: grid;/)      // From date / To date: label above the field, like Month
})
