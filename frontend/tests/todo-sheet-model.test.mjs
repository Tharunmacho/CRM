import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(relative) {
  const source = await readFile(new URL(relative, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}

const model = await load('../src/screens/todos/sheet-model.ts')
const { SECTIONS, WORDS, buildRows, ensureRows, trailingBlank, enterAction, enterTarget, tally, countText, shiftDay, dayText, presetRange, periodText, needsSave, changesOf, draftOf,
  carriedText, stampText, sectionLines, isBlank, emptyValues } = model

let n = 0
const key = () => `k${(n += 1)}`
const line = (over = {}) => ({
  id: 'l' + (n += 1), ownerId: 'u', ownerName: 'Priya', workDate: '2026-12-01', section: 'recruitment', client: 'Al Ghurair, Dubai', purpose: 'Arrange air tickets',
  contact: 'Sabarish', remarks: 'Confirm names', status: 'pending', position: 0, carried: false, overdue: false, createdAt: '2026-12-01T05:00:00Z',
  createdByName: 'Priya', updatedAt: '2026-12-01T05:00:00Z', updatedByName: 'Priya', completedAt: null, completedByName: '', activity: '', ...over,
})

test('the six sections follow the client template, in order', () => {
  assert.deepEqual(SECTIONS.map(s => s.key), ['recruitment', 'admin', 'meetings', 'interviews', 'receivables', 'payables'])
  assert.deepEqual(SECTIONS.map(s => s.label), ['Recruitment Follow-up', 'Admin Follow-up', 'Meetings & Appointments', 'Interviews', 'Receivables', 'Payables'])
  assert.equal(SECTIONS[0].activities.join(' • '), 'Client requirements • Candidates • Offers • Visa • Travel')
})

test('every module has its own activities and its own words for the columns', () => {
  assert.deepEqual(SECTIONS.map(s => s.activities.length), [5, 5, 4, 4, 4, 5])
  assert.deepEqual(SECTIONS[4].activities, ['Invoices', 'Client payments', 'Overdue', 'Collection'])
  assert.deepEqual(SECTIONS[5].activities, ['Suppliers', 'Associates', 'Medical', 'Expenses', 'Due dates'])
  assert.deepEqual(SECTIONS.map(s => WORDS[s.key].client), ['Client / Vendor', 'Client / Vendor', 'With whom', 'Candidate / Client', 'Client', 'Supplier / Vendor'])
  for (const s of SECTIONS) assert.ok(WORDS[s.key].clientHint && WORDS[s.key].purposeHint && WORDS[s.key].contactHint && WORDS[s.key].remarksHint)
})

test('an empty section gets one empty row, nothing else is added on its own', () => {
  const rows = buildRows([line({ section: 'interviews' })], key)
  for (const section of SECTIONS) assert.ok(rows.some(r => r.section === section.key))
  assert.equal(rows.filter(r => r.section === 'interviews').length, 1)
  assert.equal(rows.length, 6)
  assert.equal(ensureRows(rows, key).length, rows.length)
  const order = rows.map(r => SECTIONS.findIndex(s => s.key === r.section))
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
})

test('one click on Add row is one new row: the empty row that already ends a section is reused', () => {
  const rows = buildRows([], key)
  assert.equal(trailingBlank(rows, 'admin')?.id, null)
  const typed = rows.map(r => (r.section === 'admin' ? { ...r, values: { ...r.values, client: 'Office' } } : r))
  assert.equal(trailingBlank(typed, 'admin'), null)
  const saved = buildRows([line({ section: 'admin' })], key)
  assert.equal(trailingBlank(saved, 'admin'), null)
})

test('Enter in the last row with something typed adds the next row; in an empty last row it moves on', () => {
  const counts = { recruitment: 1, admin: 1, meetings: 1, interviews: 1, receivables: 1, payables: 1 }
  assert.deepEqual(enterAction({ section: 'recruitment', row: 0, column: 1 }, counts, true), { kind: 'add', section: 'recruitment', column: 1 })
  assert.deepEqual(enterAction({ section: 'recruitment', row: 0, column: 1 }, counts, false), { kind: 'move', target: { section: 'admin', row: 0, column: 1 } })
  assert.equal(enterAction({ section: 'payables', row: 0, column: 0 }, counts, false), null)
  const more = { ...counts, recruitment: 3 }
  assert.deepEqual(enterAction({ section: 'recruitment', row: 0, column: 2 }, more, true), { kind: 'move', target: { section: 'recruitment', row: 1, column: 2 } })
})

test('the activity and the module count as changes to save', () => {
  const saved = draftOf(line())
  assert.equal(changesOf(saved), null)
  assert.deepEqual(changesOf({ ...saved, activity: 'Visa' }), { activity: 'Visa' })
  assert.deepEqual(changesOf({ ...saved, section: 'payables', activity: '' }), { section: 'payables' })
  assert.equal(needsSave({ ...saved, activity: 'Visa' }), true)
  const draft = buildRows([], key)[0]
  assert.equal(needsSave({ ...draft, activity: 'Visa' }), false)
})

test('Enter moves down the column, then to the next section, and stops at the very end', () => {
  const counts = { recruitment: 2, admin: 1, meetings: 0, interviews: 3, receivables: 1, payables: 1 }
  assert.deepEqual(enterTarget({ section: 'recruitment', row: 0, column: 2 }, counts), { section: 'recruitment', row: 1, column: 2 })
  assert.deepEqual(enterTarget({ section: 'recruitment', row: 1, column: 3 }, counts), { section: 'admin', row: 0, column: 3 })
  assert.deepEqual(enterTarget({ section: 'admin', row: 0, column: 0 }, counts), { section: 'interviews', row: 0, column: 0 })
  assert.equal(enterTarget({ section: 'payables', row: 0, column: 1 }, counts), null)
})

test('counts: pending and completed per section, completion rate, carried and overdue', () => {
  const rows = [
    draftOf(line()), draftOf(line({ status: 'completed' })), draftOf(line({ carried: true, overdue: true })),
    ...buildRows([], key).slice(0, 1),
  ]
  assert.deepEqual(tally(rows), { total: 3, completed: 1, pending: 2, carried: 1, overdue: 1, rate: 33 })
  assert.equal(countText({ pending: 3, completed: 2 }), '3 pending · 2 completed')
  assert.equal(countText({ pending: 0, completed: 2 }), '2 completed')
  assert.equal(countText({ pending: 4, completed: 0 }), '4 pending')
  assert.equal(countText({ pending: 0, completed: 0 }), 'No entries')
  assert.equal(tally([]).rate, 0)
})

test('a completed carried line is no longer overdue in the counts', () => {
  const row = { ...draftOf(line({ carried: true, overdue: true })), status: 'completed' }
  assert.equal(tally([row]).overdue, 0)
})

test('what still has to be saved', () => {
  const saved = draftOf(line())
  assert.equal(needsSave(saved), false)
  assert.equal(needsSave({ ...saved, values: { ...saved.values, remarks: 'Booked' } }), true)
  assert.equal(needsSave({ ...saved, status: 'completed' }), true)
  assert.equal(needsSave({ ...saved, values: emptyValues() }), true)
  const draft = buildRows([], key)[0]
  assert.equal(needsSave(draft), false)
  assert.equal(needsSave({ ...draft, values: { ...draft.values, purpose: '  ' } }), false)
  assert.equal(needsSave({ ...draft, values: { ...draft.values, purpose: 'Call' } }), true)
  assert.deepEqual(changesOf({ ...saved, values: { ...saved.values, remarks: ' Booked ' } }), { remarks: 'Booked' })
  assert.equal(changesOf(saved), null)
})

test('days: shifting, wording and quick report periods', () => {
  assert.equal(shiftDay('2026-12-01', -1), '2026-11-30')
  assert.equal(shiftDay('2026-12-31', 1), '2027-01-01')
  assert.equal(shiftDay('2026-03-01', -1), '2026-02-28')
  assert.equal(dayText('2026-12-01'), '1 Dec 2026')
  assert.equal(dayText('2026-11-28', false), '28 Nov')
  assert.deepEqual(presetRange('today', '2026-12-01'), { from: '2026-12-01', to: '2026-12-01' })
  assert.deepEqual(presetRange('yesterday', '2026-12-01'), { from: '2026-11-30', to: '2026-11-30' })
  assert.deepEqual(presetRange('week', '2026-12-01'), { from: '2026-11-25', to: '2026-12-01' })
  assert.deepEqual(presetRange('month', '2026-12-17'), { from: '2026-12-01', to: '2026-12-17' })
  assert.equal(periodText('2026-12-01', '2026-12-01'), '1 Dec 2026')
  assert.equal(periodText('2026-11-25', '2026-12-01'), '25 Nov to 1 Dec 2026')
  assert.equal(periodText('2025-12-25', '2026-01-02'), '25 Dec 2025 to 2 Jan 2026')
})

test('stamps say who and when, and carried lines say where from', () => {
  const pending = { status: 'pending', line: line({ updatedByName: 'Anita', updatedAt: '2026-12-01T08:35:00Z' }) }
  assert.equal(stampText(pending, 'Asia/Kolkata'), 'Anita · 1 Dec, 14:05')
  const done = { status: 'completed', line: line({ status: 'completed', completedByName: 'Ravi', completedAt: '2026-12-01T10:00:00Z' }) }
  assert.equal(stampText(done, 'Asia/Kolkata'), 'Done by Ravi · 1 Dec, 15:30')
  assert.equal(stampText({ status: 'pending', line: null }, 'Asia/Kolkata'), '')
  assert.equal(carriedText(line({ carried: true, workDate: '2026-11-28' })), 'Carried from 28 Nov')
  assert.equal(carriedText(line()), null)
})

test('report lines read by day, then person', () => {
  const rows = [line({ id: 'a', workDate: '2026-12-02', ownerName: 'Anita' }), line({ id: 'b', workDate: '2026-12-01', ownerName: 'Ravi' }),
    line({ id: 'c', workDate: '2026-12-01', ownerName: 'Anita' }), line({ id: 'd', section: 'payables' })]
  assert.deepEqual(sectionLines(rows, 'recruitment').map(r => r.id), ['c', 'b', 'a'])
})
