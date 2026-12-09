import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

/* The Excel download every table offers (src/shared/lib/excel-table.ts): S.No first, clean cells, safe shapes. */
const moduleUrl = async (source) => {
  const { default: ts } = await import('typescript')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
}
const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')
const m = process.features.typescript ? await import('../src/shared/lib/excel-table.ts')
  : await import(await moduleUrl(await read('../src/shared/lib/excel-table.ts')))

test('the file name says what the list is and the day it was taken', () => {
  assert.equal(m.excelFileName('Clients', new Date(2026, 11, 9)), 'Clients 2026-12-09.xlsx')
  assert.equal(m.excelFileName('  Staff   directory.xlsx ', new Date(2026, 0, 5)), 'Staff directory 2026-01-05.xlsx')
  const long = m.excelFileName('🛠'.repeat(170) + ' candidates', new Date(2026, 11, 9))
  assert.equal(Array.from(long).length, 150)
  assert.ok(long.endsWith(' 2026-12-09.xlsx'))
  assert.equal(m.excelFileName('', new Date(2026, 0, 5)), 'Export 2026-01-05.xlsx')
})

test('cells: numbers stay numbers, lists join, yes/no reads as words, blanks stay blank, spacing is tidied', () => {
  assert.equal(m.excelCell(4), 4)
  assert.equal(m.excelCell(Number.NaN), '')
  assert.equal(m.excelCell(true), 'Yes')
  assert.equal(m.excelCell(false), 'No')
  assert.equal(m.excelCell(null), '')
  assert.equal(m.excelCell(undefined), '')
  assert.equal(m.excelCell(['TIG', '', null, 'MIG']), 'TIG, MIG')
  assert.equal(m.excelCell('  AAE   Sharjah \n  Chandra '), 'AAE Sharjah\nChandra')
  assert.equal(m.excelCell(new Date(2026, 11, 9)), '09/12/2026')
})

test('S.No is added as the first column and numbers the rows in the order given, once', () => {
  const table = { fileName: 'Jobs', columns: ['Job', 'Client'], rows: [['Painter', 'AAE'], ['Welder', 'AAE']] }
  const numbered = m.withSerial(table)
  assert.deepEqual(numbered.columns, ['S.No', 'Job', 'Client'])
  assert.deepEqual(numbered.rows, [[1, 'Painter', 'AAE'], [2, 'Welder', 'AAE']])
  assert.equal(m.withSerial(numbered), numbered, 'a table that already starts with S.No keeps it')
  assert.equal(m.withSerial({ ...table, columns: ['S NO', 'Job'] }).columns[0], 'S NO')
})

test('the request body is S.No-numbered, rectangular and names its sheet', () => {
  const body = m.excelBody({ fileName: 'Clients 2026-12-09.xlsx', columns: ['Company', 'Openings'], rows: [['AAE', 4], ['Annapoorna']] })
  assert.deepEqual(body, {
    fileName: 'Clients 2026-12-09.xlsx', sheet: 'Clients 2026-12-09',
    columns: ['S.No', 'Company', 'Openings'], rows: [[1, 'AAE', 4], [2, 'Annapoorna', '']],
  })
  assert.equal(m.excelBody({ fileName: 'x', sheet: 'A very long sheet name that Excel would refuse', columns: ['A'], rows: [] }).sheet.length, 31)
})

test('a summary opts into a bold final row and ordinary requests omit the option', () => {
  const summary = { fileName: 'Summary', columns: ['Count'], rows: [[7], [7]] }
  assert.equal(m.excelBody({ ...summary, boldLastRow: true }).boldLastRow, true)
  for (const table of [summary, { ...summary, boldLastRow: false }]) {
    assert.ok(!Object.hasOwn(m.excelBody(table), 'boldLastRow'))
  }
})

test('excelTable reads rows through the same columns the screen renders', () => {
  const columns = [{ header: 'Job', value: (row) => row.title }, { header: 'Skills', value: (row) => row.skills }]
  assert.deepEqual(m.excelTable('Jobs', columns, [{ title: 'Painter', skills: ['Spray', 'Brush'] }]), {
    fileName: 'Jobs', sheet: undefined, columns: ['Job', 'Skills'], rows: [['Painter', 'Spray, Brush']],
  })
})

test('DataTable columns export their headings and values, never the actions column or a headless column', async () => {
  const source = await read('../src/shared/ui/table-excel.ts')
  assert.match(source, /!column\.actions/)
  assert.match(source, /column\.header\.trim\(\) !== ''/)
  assert.match(source, /column\.exportValue \?\? column\.value/)
  const button = await read('../src/shared/ui/excel-button.tsx')
  assert.match(button, /downloadTableExcel\(await table\(\)\)/)
  assert.match(button, /'warn'/)
})

test('a list the server pages is read in full for its download, page after page, and a list too long is refused', async () => {
  const items = Array.from({ length: 53 }, (_, index) => ({ id: `r${index}` }))
  const asked = []
  const fetchPage = async (index) => { asked.push(index); return { rows: items.slice(index * 20, index * 20 + 20), total: items.length } }
  const rows = await m.collectPages(fetchPage)
  assert.deepEqual(rows.map(row => row.id), items.map(row => row.id))
  assert.deepEqual([...asked].sort((a, b) => a - b), [0, 1, 2], 'three pages of 20 hold 53 rows')
  await assert.rejects(m.collectPages(fetchPage, { cap: 50 }), /53 rows; one Excel file takes up to 50/)
  const single = await m.collectPages(async () => ({ rows: [{ id: 'a' }], total: 1 }))
  assert.deepEqual(single, [{ id: 'a' }])
  const empty = await m.collectPages(async () => ({ rows: [], total: 0 }))
  assert.deepEqual(empty, [])
})

test('a changing, repeated or short page fails before a workbook can be produced', async () => {
  const page = (total, ...ids) => ({ total, rows: ids.map(id => ({ id })) })
  for (const pages of [
    [page(4, 'a', 'b'), page(4, 'b', 'c')],
    [page(4, 'a', 'b'), page(4)],
    [page(4, 'a', 'b'), page(4, 'c')],
    [page(4, 'a', 'b'), page(5, 'c', 'd')],
    [page(4)],
    [page(1, 'a', 'b')],
  ]) {
    await assert.rejects(m.collectPages(async index => pages[index], { keyOf: row => row.id }), /incomplete/)
    await assert.rejects(m.collectPages(async index => pages[index]), /incomplete/)
  }
  const twins = await m.collectPages(async () => page(2, 'a', 'a'))
  assert.equal(twins.length, 2)
})

test('the collector supports the workbook row limit and refuses the next row before fetching later pages', async () => {
  const total = 50_000
  const rows = await m.collectPages(async i => ({ rows: Array.from({ length: 100 }, (_, n) => i * 100 + n), total }), { keyOf: String })
  assert.equal(rows.length, total)
  assert.equal(rows.at(-1), 49_999)
  await assert.rejects(m.collectPages(async index => {
    assert.equal(index, 0)
    return { rows: [1], total: total + 1 }
  }), /50,001 rows/)
  assert.throws(() => m.excelBody({ fileName: 'x', columns: ['Name'], rows: [['a', 'extra']] }), /more values/)
  assert.throws(() => m.excelBody({ fileName: 'x', columns: Array(100).fill('A'), rows: [] }), /100 columns/)
  assert.throws(() => m.excelBody({ fileName: 'x', columns: Array(19).fill('A'), rows: Array(total).fill([]) }), /1,000,000 cells/)
})
