import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

const source = await readFile(new URL('../src/features/reports/custom-reports-api.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source.replace("import { api } from '@/shared/api/client'", `
  export const calls = []
  const api = Object.fromEntries(['get', 'post', 'patch'].map(method => [method, (...args) => {
    calls.push([method, ...args])
    return Promise.resolve()
  }]))
`), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
const { calls, customReportsApi, entryPatch } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

test('lists, writes and filters custom reports with the API field names and zero-based pages', async () => {
  const signal = new AbortController().signal
  await customReportsApi.list('u/1', signal)
  await customReportsApi.create('Weekly work')
  await customReportsApi.update('p/1', { columns: [{ id: 'a', name: 'Notes' }] })
  await customReportsApi.rows('p/1', { q: '  A & B  ', status: 'pending', from: '2026-12-01', to: '2026-12-10' }, 0, 100, signal)
  await customReportsApi.addEntry('p/1', { cells: { a: 'New item' }, status: 'pending' })
  await customReportsApi.editEntry('p/1', 'r/1', { status: 'completed' })
  await customReportsApi.moveEntry('p/1', 'r/1', 'up')
  assert.deepEqual(calls, [
    ['get', '/custom-reports?owner=u%2F1', { fresh: true, signal }],
    ['post', '/custom-reports', { title: 'Weekly work' }],
    ['patch', '/custom-reports/p%2F1', { columns: [{ id: 'a', name: 'Notes' }] }],
    ['get', '/custom-reports/p%2F1/rows?page=0&pageSize=100&q=A+%26+B&status=pending&from=2026-12-01&to=2026-12-10', { fresh: true, signal }],
    ['post', '/custom-reports/p%2F1/rows', { cells: { a: 'New item' }, status: 'pending' }],
    ['patch', '/custom-reports/p%2F1/rows/r%2F1', { status: 'completed' }],
    ['post', '/custom-reports/p%2F1/rows/r%2F1/move', { direction: 'up' }],
  ])
})

test('editing sends only changed fields and includes explicit cell clears', () => {
  const entry = { cells: { a: 'Keep', b: 'Clear', c: 'Old' }, status: 'pending' }
  assert.deepEqual(entryPatch(entry, { cells: { a: 'Keep', b: '', c: 'New', d: '' }, status: 'pending' }), { cells: { b: '', c: 'New' } })
  assert.deepEqual(entryPatch(entry, { cells: entry.cells, status: 'completed' }), { status: 'completed' })
  assert.deepEqual(entryPatch(entry, entry), {})
})

const modelSource = await readFile(new URL('../src/features/reports/custom-report-model.ts', import.meta.url), 'utf8')
const model = await import(`data:text/javascript;base64,${Buffer.from(ts.transpileModule(modelSource, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText).toString('base64')}`)
const entry = (id, over = {}) => ({ id, cells: { a: id }, status: 'pending', position: 0, createdAt: '2026-12-11T10:15:00Z', updatedAt: '2026-12-11T10:15:00Z', ...over })
const draft = key => ({ key, section: 'recruitment', id: null, cells: {}, status: 'pending', line: null })

test('the Date & time stamp is the agency time, day month year and a 12-hour clock', () => {
  assert.equal(model.entryStamp('2026-12-11T10:15:00Z', 'Asia/Kolkata'), '11 Dec 2026, 3:45 pm')
  assert.equal(model.entryStamp('2026-12-10T20:05:00Z', 'Asia/Kolkata'), '11 Dec 2026, 1:35 am')
  assert.equal(model.entryStamp('', 'Asia/Kolkata'), '')
  assert.equal(model.entryStamp('not a time', 'Asia/Kolkata'), '')
})

test('a saved entry becomes a To Do sheet row keyed by its id, never carried or overdue', () => {
  const row = model.entryRow(entry('r1', { status: 'completed', position: 4 }))
  assert.equal(row.key, 'r1')
  assert.equal(row.id, 'r1')
  assert.equal(row.section, 'recruitment')
  assert.deepEqual(row.cells, { a: 'r1' })
  assert.equal(row.line.carried, false)
  assert.equal(row.line.overdue, false)
  assert.equal(row.line.position, 4)
  assert.equal(row.line.createdAt, '2026-12-11T10:15:00Z')
})

test('a move swaps the two rows on screen, or asks for a fresh read when one of them is not shown', () => {
  const rows = ['a', 'b', 'c'].map(id => model.entryRow(entry(id)))
  assert.deepEqual(model.swapRows(rows, 'c', 'b').map(row => row.id), ['a', 'c', 'b'])
  assert.deepEqual(rows.map(row => row.id), ['a', 'b', 'c'])
  assert.equal(model.swapRows(rows, 'a', 'hidden'), null)
})

test('move up and down are off at the ends of the whole report, for unsaved rows, and both on under a filter', () => {
  const rows = [...['a', 'b'].map(id => model.entryRow(entry(id))), draft('new')]
  assert.deepEqual(model.moveLimits(rows, 0, 0, 0, false), { up: false, down: true })
  assert.deepEqual(model.moveLimits(rows, 1, 0, 0, false), { up: true, down: false })
  assert.deepEqual(model.moveLimits(rows, 2, 0, 0, false), { up: false, down: false })
  assert.deepEqual(model.moveLimits(rows, 0, 1, 2, false), { up: true, down: true })
  assert.deepEqual(model.moveLimits(rows, 1, 0, 2, false), { up: true, down: true })
  assert.deepEqual(model.moveLimits(rows, 0, 0, 0, true), { up: true, down: true })
  assert.equal(model.lastPageOf(0, 50), 0)
  assert.equal(model.lastPageOf(101, 50), 2)
})

test('the column dialog saves the columns in the order the owner left them', () => {
  const current = [{ id: 'x', name: 'X' }, { id: 'y', name: 'Y' }]
  assert.deepEqual(model.savedColumns(current, 'edit', [{ id: 'y', name: 'Y' }, { id: 'x', name: 'X' }]).map(column => column.id), ['y', 'x'])
  assert.deepEqual(model.savedColumns(current, 'add', [{ id: 'z', name: 'Z' }]).map(column => column.id), ['x', 'y', 'z'])
})

test('the page is the To Do sheet: S.No, then Date & time, the To Do row, cell editors and column dialogs, Add row and row moves', async () => {
  const sheet = await readFile(new URL('../src/features/reports/custom-report-sheet.tsx', import.meta.url), 'utf8')
  assert.match(sheet, /<th scope="col">S\.No<\/th>\s*<th scope="col">Date &amp; time<\/th>/)
  assert.match(sheet, /<table className="td-grid"/)
  assert.match(sheet, /<TodoRow /)
  assert.match(sheet, /readOnly=\{!editable\}/)
  assert.match(sheet, /enterAction/)
  assert.match(sheet, /<ColumnActions /)
  assert.match(sheet, /Add row/)
  assert.match(sheet, /ArrowUp[^]*ArrowDown/)
  assert.match(sheet, /td-colmove-btn td-rowmove/)
  assert.match(sheet, /header: 'Date & time'/)
  const page = await readFile(new URL('../src/features/reports/custom-reports.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(page, /Add entry|ReportEntryDialog/)
  const row = await readFile(new URL('../src/screens/todos/todo-row.tsx', import.meta.url), 'utf8')
  assert.match(row, /\{lead\}[^]*<CellEditor/)
})
