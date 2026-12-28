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
const { SECTIONS, sectionsFor, KINDS, buildRows, ensureRows, trailingBlank, enterAction, shiftDay, dayText, presetRange, periodText, needsSave, changesOf, draftOf, carriedText, stampText,
  sectionLines, isBlank, isEarlier, earlierOf, isEmptyRow, emptyColumns, subjectOf, shownValue, blankRow, formatNumber, parseShow, passesShow, passportOrder, isSerialColumn } = model

let n = 0
const key = () => `k${(n += 1)}`
const col = (id, section = 'recruitment', over = {}) => ({ id, section, name: id.toUpperCase(), kind: 'text', options: [], position: 0, ...over })
const columnsWith = (section, ...list) => ({ ...emptyColumns(), [section]: list })
const line = (over = {}) => ({
  id: 'l' + (n += 1), ownerId: 'u', ownerName: 'Priya', workDate: '2026-12-01', section: 'recruitment', cells: { a: 'Al Ghurair, Dubai', b: 'Arrange air tickets' }, legacy: null,
  status: 'pending', position: 0, carried: false, overdue: false, createdAt: '2026-12-01T05:00:00Z',
  createdByName: 'Priya', updatedAt: '2026-12-01T05:00:00Z', updatedByName: 'Priya', completedAt: null, completedByName: '', ...over,
})
const A = col('a'), B = col('b')

test('the boxes follow the client template, in order (Passport after Admin), and carry no preset activities or columns', () => {
  assert.deepEqual(SECTIONS.map(s => s.key), ['recruitment', 'admin', 'passport', 'meetings', 'interviews', 'receivables', 'payables'])
  assert.deepEqual(SECTIONS.map(s => s.label), ['Recruitment Follow-up', 'Admin Follow-up', 'Passport', 'Meetings & Appointments', 'Interviews', 'Receivables', 'Payables'])
  assert.ok(SECTIONS.every(s => Object.keys(s).sort().join() === 'key,label'))
  assert.deepEqual(Object.values(emptyColumns()), [[], [], [], [], [], [], [], []])
  assert.deepEqual(sectionsFor(false), SECTIONS)
  assert.deepEqual(sectionsFor(true).map(section => section.key), ['recruitment', 'admin', 'priority', 'passport', 'meetings', 'interviews', 'receivables', 'payables'])
  assert.deepEqual(KINDS.map(k => k.key), ['text', 'longtext', 'dropdown', 'date', 'number'])
})

test('a box with columns always has a row to type in; a box without columns has none', () => {
  const rows = buildRows([line({ section: 'interviews' })], key, { ...columnsWith('recruitment', A), interviews: [col('x', 'interviews')] })
  assert.deepEqual(rows.map(r => r.section), ['recruitment', 'interviews'])             // interviews has its line, recruitment gets one empty row
  assert.equal(buildRows([], key, emptyColumns()).length, 0)
  const twice = ensureRows(rows, key, { ...columnsWith('recruitment', A), interviews: [col('x', 'interviews')] })
  assert.equal(twice.length, rows.length)
  const order = rows.map(r => SECTIONS.findIndex(s => s.key === r.section))
  assert.deepEqual(order, [...order].sort((a, b) => a - b))
})

test('one click on Add entry is one new row: the empty row that already ends a box is reused', () => {
  const columns = columnsWith('admin', col('a', 'admin'))
  const rows = buildRows([], key, columns)
  assert.equal(trailingBlank(rows, 'admin')?.id, null)
  const typed = rows.map(r => ({ ...r, cells: { a: 'Office' } }))
  assert.equal(trailingBlank(typed, 'admin'), null)
  assert.equal(trailingBlank(buildRows([line({ section: 'admin' })], key, columns), 'admin'), null)
})

test('Enter moves down the column; in the last row it adds a row when something is typed, else it just leaves the cell', () => {
  assert.deepEqual(enterAction({ row: 0, column: 2 }, 3, true), { kind: 'move', target: { row: 1, column: 2 } })
  assert.deepEqual(enterAction({ row: 0, column: 2 }, 3, false), { kind: 'move', target: { row: 1, column: 2 } })
  assert.deepEqual(enterAction({ row: 2, column: 1 }, 3, true), { kind: 'add', column: 1 })
  assert.equal(enterAction({ row: 0, column: 0 }, 1, false), null)
})

test('cells are compared by column id, only for the live columns; a hidden (deleted) column never counts', () => {
  const saved = draftOf(line({ cells: { a: 'Al Ghurair', gone: 'kept in the database' } }))
  assert.equal(changesOf(saved, [A, B]), null)
  assert.deepEqual(changesOf({ ...saved, cells: { ...saved.cells, b: ' Tickets ' } }, [A, B]), { b: 'Tickets' })
  assert.deepEqual(changesOf({ ...saved, cells: { ...saved.cells, a: '' } }, [A, B]), { a: '' })           // an empty value clears the cell
  assert.equal(changesOf({ ...saved, cells: { ...saved.cells, gone: 'edited' } }, [A, B]), null)
  assert.equal(needsSave({ ...saved, status: 'completed' }, [A, B]), true)
  assert.equal(needsSave({ ...saved, cells: { ...saved.cells, a: '' } }, [A, B]), true)                     // cleared: the line is deleted
  const draft = blankRow('recruitment', key())
  assert.equal(needsSave(draft, [A, B]), false)
  assert.equal(needsSave({ ...draft, cells: { a: '   ' } }, [A, B]), false)
  assert.equal(needsSave({ ...draft, cells: { a: 'Call' } }, [A, B]), true)
  assert.equal(needsSave({ ...draft, cells: { gone: 'Call' } }, [A, B]), false)
})

test('blank rows, empty rows and what names a row to a screen reader', () => {
  assert.equal(isBlank({}), true)
  assert.equal(isBlank({ a: ' ', b: '' }), true)
  assert.equal(isBlank({ a: 'x' }), false)
  const row = { ...blankRow('recruitment', key()), cells: { a: '', b: ' Vendor ', gone: 'hidden' } }
  assert.equal(isEmptyRow(row, [A]), true)
  assert.equal(isEmptyRow(row, [A, B]), false)
  assert.equal(subjectOf(row, [A, B]), 'Vendor')
  assert.equal(subjectOf(blankRow('recruitment', key()), [A]), '')
})

test('lines written before columns existed are listed as earlier entries, not as rows of the grid', () => {
  const old = line({ cells: {}, legacy: { activity: '', client: 'Care India', purpose: 'Update CRM', contact: '', remarks: '' } })
  const mixed = line({ cells: { a: 'New words' }, legacy: { activity: '', client: 'Old', purpose: '', contact: '', remarks: '' } })
  assert.equal(isEarlier(old), true)
  assert.equal(isEarlier(mixed), false)
  assert.equal(isEarlier(line()), false)
  assert.deepEqual(earlierOf([old, mixed, line({ section: 'admin', cells: {}, legacy: old.legacy })], 'recruitment').map(l => l.id), [old.id])
  const rows = buildRows([old, mixed], key, columnsWith('recruitment', A))
  assert.deepEqual(rows.map(r => r.id), [mixed.id])
})

test('a date cell reads as a day; other values show as stored', () => {
  assert.equal(shownValue(col('d', 'recruitment', { kind: 'date' }), '2026-12-05'), '5 Dec 2026')
  assert.equal(shownValue(A, '2026-12-05'), '2026-12-05')
  assert.equal(shownValue(col('d', 'recruitment', { kind: 'date' }), ''), '')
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

test('numbers read with thousands separators, the stored value is untouched', () => {
  assert.equal(formatNumber('12500.5'), '12,500.5')
  assert.equal(formatNumber('1000000'), '1,000,000')
  assert.equal(formatNumber('-1234.50'), '-1,234.50')
  assert.equal(formatNumber('12,500.5'), '12,500.5')
  assert.equal(formatNumber('999'), '999')
  assert.equal(formatNumber('12.'), '12.')
  assert.equal(formatNumber(''), '')
  assert.equal(formatNumber('abc'), 'abc')
  assert.equal(shownValue(col('n', 'recruitment', { kind: 'number' }), '4500'), '4,500')
})

test('the Passport register reads newest first: highest S.No on top, a new unsaved row above all, the numbers untouched', () => {
  assert.ok(isSerialColumn({ name: 'S.NO.' }) && isSerialColumn({ name: 's no' }) && !isSerialColumn({ name: 'Name' }))
  const saved = (id, serial, position) => draftOf(line({ id, section: 'passport', position, cells: { sn: serial, nm: 'Candidate ' + id } }))
  // the server's order (by position): old rows ascending, as the register was first set up, with one added later on top
  const rows = [saved('p120', '120', -1), saved('p1', '1', 0), saved('p2', '2', 1), saved('p10', '10', 2), saved('none', '', 3), saved('p3', '1,003', 4)]
  const ordered = passportOrder(rows, 'sn')
  assert.deepEqual(ordered.map(r => r.id), ['p3', 'p120', 'p10', 'p2', 'p1', 'none'])   // numeric, not text order; no serial goes last
  assert.deepEqual(ordered.map(r => r.cells.sn), ['1,003', '120', '10', '2', '1', ''])  // values unchanged
  assert.deepEqual(rows.map(r => r.id), ['p120', 'p1', 'p2', 'p10', 'none', 'p3'])       // input not mutated
  // "Add entry": the draft stays on top whatever its place in the list
  const draft = { ...blankRow('passport', 'draft-1'), cells: { nm: 'New' } }
  assert.deepEqual(passportOrder([...rows, draft], 'sn').map(r => r.key)[0], 'draft-1')
  // once saved it carries the next serial and leads the saved rows
  const added = saved('p121', '121', -2)
  assert.deepEqual(passportOrder([...rows, added], 'sn').slice(0, 2).map(r => r.id), ['p3', 'p121'])
  // a serial being typed does not move the row; the saved value decides
  const typing = { ...rows[1], cells: { ...rows[1].cells, sn: '9999' } }
  assert.deepEqual(passportOrder([rows[0], typing], 'sn').map(r => r.id), ['p120', 'p1'])
  assert.deepEqual(passportOrder([], 'sn'), [])
})

test('the Show filter: unknown values mean All, a status keeps only its own', () => {
  assert.equal(parseShow(null), 'all')
  assert.equal(parseShow('nonsense'), 'all')
  assert.equal(parseShow('pending'), 'pending')
  assert.equal(parseShow('completed'), 'completed')
  assert.ok(passesShow('pending', 'all') && passesShow('completed', 'all'))
  assert.ok(passesShow('pending', 'pending') && !passesShow('completed', 'pending'))
  assert.ok(passesShow('completed', 'completed') && !passesShow('pending', 'completed'))
})
