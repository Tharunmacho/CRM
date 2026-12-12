import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

const source = await readFile(new URL('../src/features/reports/custom-reports-api.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source.replace("import { api } from '@/shared/api/client'", `
  export const calls = []
  const api = Object.fromEntries(['get', 'post', 'patch', 'del'].map(method => [method, (...args) => {
    calls.push([method, ...args])
    return Promise.resolve()
  }]))
`), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
const { calls, customReportsApi, entryPatch, reportEntries } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

test('reads a person\'s sheet, the earlier pages, and writes rows and columns through the report\'s own endpoints', async () => {
  const signal = new AbortController().signal
  await customReportsApi.sheet(undefined, signal)
  await customReportsApi.sheet('u/1', signal)
  await customReportsApi.list(undefined, signal)
  await customReportsApi.update('p/1', { columns: [{ id: 'a', name: 'Notes' }] })
  await customReportsApi.deleteColumn('p/1', 'c/1')
  await customReportsApi.rows('p/1', { q: '  A & B  ', status: 'pending', from: '2026-12-01', to: '2026-12-10' }, 0, 100, signal)
  await customReportsApi.addEntry('p/1', { cells: { a: 'New item' }, status: 'pending' })
  await customReportsApi.editEntry('p/1', 'r/1', { status: 'completed' })
  await customReportsApi.moveEntry('p/1', 'r/1', 'up')
  await customReportsApi.deletePage('p/2')
  assert.deepEqual(calls, [
    ['get', '/custom-reports/sheet', { fresh: true, signal }],
    ['get', '/custom-reports/sheet?userId=u%2F1', { fresh: true, signal }],
    ['get', '/custom-reports', { fresh: true, signal }],
    ['patch', '/custom-reports/p%2F1', { columns: [{ id: 'a', name: 'Notes' }] }],
    ['del', '/custom-reports/p%2F1/columns/c%2F1'],
    ['get', '/custom-reports/p%2F1/rows?page=0&pageSize=100&q=A+%26+B&status=pending&from=2026-12-01&to=2026-12-10', { fresh: true, signal }],
    ['post', '/custom-reports/p%2F1/rows', { cells: { a: 'New item' }, status: 'pending' }],
    ['patch', '/custom-reports/p%2F1/rows/r%2F1', { status: 'completed' }],
    ['post', '/custom-reports/p%2F1/rows/r%2F1/move', { direction: 'up' }],
    ['del', '/custom-reports/p%2F2'],
  ])
  assert.equal('create' in customReportsApi, false) // no new pages: each person has exactly one sheet
})

test('a sheet that is not started yet reads as empty and writes nothing; a started one goes to its own rows', async () => {
  calls.length = 0
  const empty = reportEntries(null)
  assert.deepEqual(await empty.rows({ q: '', status: '', from: '', to: '' }, 2, 50), { items: [], total: 0, page: 2, pageSize: 50 })
  await assert.rejects(empty.add({ cells: {}, status: 'pending' }))
  assert.deepEqual(calls, [])
  await reportEntries('p/1').edit('r/1', { status: 'pending' })
  await reportEntries('p/1').remove('r/1')
  assert.deepEqual(calls, [['patch', '/custom-reports/p%2F1/rows/r%2F1', { status: 'pending' }], ['del', '/custom-reports/p%2F1/rows/r%2F1']])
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

test('the sheet and its Excel have the same columns: Date & time, the person\'s columns, Status, then Updated when shown', () => {
  assert.deepEqual(model.sheetLayout(['a', 'b'], false), ['createdAt', 'a', 'b', 'status'])
  assert.deepEqual(model.sheetLayout([], true), ['createdAt', 'status', 'updatedAt'])
})

test('the page is the To Do sheet: S.No, then Date & time, the To Do row, cell editors and column dialogs, Add row and row moves', async () => {
  const sheet = await readFile(new URL('../src/features/reports/custom-report-sheet.tsx', import.meta.url), 'utf8')
  assert.match(sheet, /<th scope="col">S\.No<\/th>\s*<th scope="col">Date &amp; time<\/th>/)
  assert.match(sheet, /<table className="td-grid"/)
  assert.match(sheet, /<TodoRow /)
  assert.match(sheet, /readOnly=\{!editable\}/)
  assert.match(sheet, /const editable = !!design/)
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

const readSource = name => readFile(new URL(`../src/features/reports/${name}`, import.meta.url), 'utf8')

test('one custom report per person: no page list, no New page / Rename page; the earlier pages are read-only and only their owner deletes one', async () => {
  const page = await readSource('custom-reports.tsx')
  const sheet = await readSource('custom-report-sheet.tsx')
  const dialogs = await readSource('custom-report-dialogs.tsx')
  for (const text of [page, sheet, dialogs]) assert.doesNotMatch(text, /New page|Rename page|PageTitleDialog|customReportsApi\.create|Report pages/)
  assert.match(page, /const TITLE = 'Custom report'/)
  assert.match(page, /Earlier pages \(\{pages\.length\}\)/)
  assert.match(page, /deletable=\{opened\.ownerId === meId\}/)
  // an earlier page is shown with no `design`, so it is read-only
  const earlier = page.slice(page.indexOf('function EarlierPage('))
  assert.match(earlier, /<CustomReportSheet title=\{page\.title\}/)
  assert.doesNotMatch(earlier, /design=/)
})

test('only an Admin/MD gets the Person select (people holds someone else), and anyone else\'s sheet is read-only with "No entries yet"', async () => {
  const page = await readSource('custom-reports.tsx')
  const sheet = await readSource('custom-report-sheet.tsx')
  assert.match(page, /const picker: PersonPicker \| undefined = people\.some\(entry => entry\.id !== me\.id\) \?/)
  assert.match(page, /useState\(me\.id\)/) // the viewer's own sheet first
  assert.match(page, /design=\{own && sheetId \?/) // only the owner's own sheet is editable
  assert.match(page, /emptyNote="No entries yet"/)
  assert.doesNotMatch(page + sheet, /Everyone|Employee/)
  assert.match(sheet, /\{people && <Field label="Person"/)
  assert.match(sheet, /await sheet\.saveAll\(\)\s*people\.onChange\(id\)/) // what was typed is saved before another sheet opens
})

test('the column tools, Add row and row moves are the owner\'s only; the owner with no columns gets "Add your first column"', async () => {
  const sheet = await readSource('custom-report-sheet.tsx')
  assert.match(sheet, /const tools = design && <ColumnActions /)
  assert.match(sheet, /\{design && <div className="td-cardtools"/)
  assert.match(sheet, /\{columns\.length === 0 && \(design\s*\? <div className="td-empty">[^]*Add your first column[^]*: <p className="td-empty is-note">\{emptyNote\}<\/p>/)
  assert.match(sheet, /\{editable && <div className="td-addbar">/)
  assert.match(sheet, /\{editable && <th scope="col" className="td-toolhead">/)
  assert.match(sheet, /\{design && columnEditor && <ReportColumnsDialog/)
})

test('Excel: saves first, then S.No and the screen\'s columns for every filtered row', async () => {
  const sheet = await readSource('custom-report-sheet.tsx')
  assert.match(sheet, /async function excel\(\) \{\s*await sheet\.saveAll\(\)/)
  assert.match(sheet, /sheetLayout\(columns\.map\(column => column\.id\), showUpdated\)/)
  assert.match(sheet, /collectPages\(async page => \{\s*const result = await store\.rows\(filters, page, EXPORT_PAGE_SIZE\)/)
  assert.match(sheet, /columns: \[SERIAL_HEADER, \.\.\.table\.columns\]/)
})
