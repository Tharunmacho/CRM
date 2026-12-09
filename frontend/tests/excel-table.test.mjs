import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

/* The Excel download every table offers (src/shared/lib/excel-table.ts): S.No first, clean cells, safe shapes. */
const moduleUrl = (source) => {
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
}
const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')
const m = await import(moduleUrl(await read('../src/shared/lib/excel-table.ts')))

test('the file name says what the list is and the day it was taken', () => {
  assert.equal(m.excelFileName('Clients', new Date(2026, 11, 9)), 'Clients 2026-12-09.xlsx')
  assert.equal(m.excelFileName('  Staff   directory.xlsx ', new Date(2026, 0, 5)), 'Staff directory 2026-01-05.xlsx')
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
  const body = m.excelBody({ fileName: 'Clients 2026-12-09.xlsx', columns: ['Company', 'Openings'], rows: [['AAE', 4, 'extra'], ['Annapoorna']] })
  assert.deepEqual(body, {
    fileName: 'Clients 2026-12-09.xlsx', sheet: 'Clients 2026-12-09',
    columns: ['S.No', 'Company', 'Openings'], rows: [[1, 'AAE', 4], [2, 'Annapoorna', '']],
  })
  assert.equal(m.excelBody({ fileName: 'x', sheet: 'A very long sheet name that Excel would refuse', columns: ['A'], rows: [] }).sheet.length, 31)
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
  assert.match(button, /downloadTableExcel\(table\(\)\)/)
  assert.match(button, /'warn'/)
})
