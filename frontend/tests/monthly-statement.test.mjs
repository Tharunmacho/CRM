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
  work: {
    candidatesAdded: 2, candidatesAssigned: 1, leadsContacted: 0, prescreened: 1, forwarded: 2, shortlisted: 1, interviews: 0, offers: 0, visas: 0, travelled: 0,
    stagesCompleted: 5, stages: { 1: 2, 2: 2, 3: 1 }, todosDue: 2, todosDone: 1, todosPending: 1, dayReportsSubmitted: 2, dayReportsExpected: 21,
  },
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

test('days show without trailing zeros, hours as h:mm, a ratio only when something is expected', () => {
  assert.equal(m.daysText(3), '3')
  assert.equal(m.daysText(3.19), '3.19')
  assert.equal(m.daysText(0.5), '0.5')
  assert.equal(m.daysText(26.810000001), '26.81')
  assert.equal(m.daysText(Number.NaN), '0')
  assert.equal(m.hoursText(9930), '165:30')
  assert.equal(m.hoursText(5), '0:05')
  assert.equal(m.hoursText(-4), '0:00')
  assert.equal(m.ratioText(2, 21), '2 / 21')
  assert.equal(m.ratioText(0, 0), '0 / 0')
  assert.equal(m.ratioText(3, null), '3')
})

test('the address and file name of a month, with the month as the server reads it (year and month numbers)', () => {
  assert.equal(m.statementPath('2026-11'), '/reports/monthly-statement?year=2026&month=11')
  assert.equal(m.statementPath('2026-01'), '/reports/monthly-statement?year=2026&month=1')
  assert.equal(m.statementExportPath('2026-11'), '/reports/monthly-statement/export?year=2026&month=11')
  assert.equal(m.statementFileName('2026-11'), 'monthly-statement-2026-11.xlsx')
})

test('each view has its own columns, no two the same, and the pay view ends in the days to deduct and the payable days', () => {
  assert.deepEqual(m.STATEMENT_VIEWS.map((view) => view.key), ['pay', 'work'])
  for (const view of ['pay', 'work']) {
    const keys = m.columnsFor(view).map((column) => column.key)
    assert.equal(new Set(keys).size, keys.length, view)
    for (const column of m.columnsFor(view)) assert.ok(column.label && column.title && column.width > 0, column.key)
  }
  assert.deepEqual(m.PAY_COLUMNS.slice(-2).map((column) => column.key), ['deduct', 'payable'])
  assert.ok(m.PAY_COLUMNS.slice(-2).every((column) => column.strong))
})

test('the table fits a 1366px laptop without sideways scroll: the fixed column widths leave room for the name', () => {
  const available = 1366 - 280 - 2 * 32 - 2   // window, the widest sidebar, the page's side gutters, the panel frame
  for (const view of ['pay', 'work']) {
    const total = m.columnsFor(view).reduce((sum, column) => sum + column.width, 0)
    assert.ok(available - total >= 170, `${view}: ${total}px of columns leaves ${available - total}px for the name`)
  }
})

test('the cells read the figures as the server sent them', () => {
  const cell = (view, key, p = person()) => m.columnsFor(view).find((column) => column.key === key).text(p)
  assert.equal(cell('pay', 'workingDays'), '25')
  assert.equal(cell('pay', 'present'), '21')
  assert.equal(cell('pay', 'hours'), '165:30')
  assert.equal(cell('pay', 'short'), '1:30')
  assert.equal(cell('pay', 'deduct'), '3.19')
  assert.equal(cell('pay', 'payable'), '26.81')
  assert.equal(cell('work', 'todos'), '1 / 2')
  assert.equal(cell('work', 'reports'), '2 / 21')
  assert.equal(cell('work', 'reports', person({ work: { ...person().work, dayReportsExpected: null } })), '2')   // the MD
  assert.equal(cell('work', 'stages'), '5')
  assert.equal(cell('work', 'forwarded'), '2')
})

test('amber marks what costs something: absence, lateness, deductions, open to-dos and missing day reports', () => {
  const warns = (key, p, view = 'pay') => !!m.columnsFor(view).find((column) => column.key === key).warn?.(p)
  assert.equal(warns('absent', person()), true)
  assert.equal(warns('absent', person({ attendance: { ...person().attendance, absentDays: 0 } })), false)
  assert.equal(warns('deduct', person({ pay: { ...person().pay, daysToDeduct: 0 } })), false)
  assert.equal(warns('payable', person()), false)
  assert.equal(warns('todos', person(), 'work'), true)
  assert.equal(warns('reports', person(), 'work'), true)
  assert.equal(warns('reports', person({ work: { ...person().work, dayReportsSubmitted: 21 } }), 'work'), false)
  assert.equal(warns('reports', person({ work: { ...person().work, dayReportsExpected: null, dayReportsSubmitted: 0 } }), 'work'), false)
})

test('the cards add up the people', () => {
  const second = person({ userId: 'u2', pay: { ...person().pay, daysToDeduct: 0.06 }, attendance: { ...person().attendance, lateDays: 0 }, work: { ...person().work, stagesCompleted: 3 } })
  assert.deepEqual(m.statementTotals([person(), second]), { people: 2, daysToDeduct: 3.25, lateDays: 3, stagesCompleted: 8 })
  assert.deepEqual(m.statementTotals([]), { people: 0, daysToDeduct: 0, lateDays: 0, stagesCompleted: 0 })
})

test('the Monthly statement tab follows the Client tracker and only an Admin or MD is offered it', () => {
  const base = tabs.pageTabs(true)
  assert.deepEqual(tabs.withStatementTab(base, false).map((tab) => tab.key), ['daily', 'lead', 'todo', 'custom', 'attendance', 'tracker', 'client-status'])
  assert.deepEqual(tabs.withStatementTab(base, true).map((tab) => tab.key), ['daily', 'lead', 'todo', 'custom', 'attendance', 'tracker', 'statement', 'client-status'])
  assert.equal(tabs.withStatementTab(base, true).at(-2).label, 'Monthly statement')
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
