import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { readFileSync } from 'node:fs'
import ts from 'typescript'

async function load(relative) {
  const source = await readFile(new URL(relative, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}

const m = await load('../src/features/reports/staff-report-model.ts')

const people = [
  { userId: 'y', name: 'Yuvaraj', role: 'Recruiter', clients: 2, counts: { 1: 2, 5: 1 }, total: 3 },
  { userId: 'v', name: 'Vathsala', role: 'Recruiter', clients: 1, counts: { 1: 1 }, total: 1 },
]
const row = (id, userId, stage, clientId) => ({ id, userId, employee: userId, date: '2026-12-02', at: '2026-12-02T10:00:00+05:30', stage, stageLabel: `S${stage}`,
  outcome: 'Passed', candidateId: `c-${id}`, candidate: 'A', passport: '', clientId, client: clientId, jobTitle: '' })
const rows = [row('1', 'y', 1, 'k1'), row('2', 'y', 1, 'k2'), row('3', 'y', 5, 'k1'), row('4', 'v', 1, 'k1')]

test('a number opens exactly its candidates, and the totals add up', () => {
  assert.deepEqual(m.pickedRows(rows, { userId: 'y', figure: 1 }, people).map(r => r.id), ['1', '2'])
  assert.deepEqual(m.pickedRows(rows, { userId: null, figure: 1 }, people).map(r => r.id), ['1', '2', '4'])
  assert.deepEqual(m.pickedRows(rows, { userId: 'y', figure: 'clients' }, people).map(r => r.id), ['1', '2', '3'])
  assert.deepEqual(m.pickedRows(rows, null, people), [])
  assert.deepEqual(m.pickedRows(rows, { userId: null, figure: 1 }, people.slice(0, 1)).map(r => r.id), ['1', '2'])   // only the employees listed
  assert.equal(m.figureOf({ userId: null, figure: 1 }, people, rows), 3)
  assert.equal(m.figureOf({ userId: 'y', figure: 'clients' }, people, rows), 2)
  assert.equal(m.figureOf({ userId: null, figure: 'clients' }, people, rows), 2)       // distinct clients of everyone
  assert.equal(m.figureOf({ userId: null, figure: 'total' }, people, rows), 4)
  assert.equal(m.pickTitle({ userId: 'y', figure: 5 }, people, [{ no: 5, label: 'Offer letter received' }]), 'Yuvaraj · Offer letter received')
})

test('the Excel request sends the candidates open, and the paths', () => {
  const range = { from: '2026-12-01', to: '2026-12-31' }
  assert.equal(m.staffReportPath(range), '/reports/monthly-statement/staff-report?from=2026-12-01&to=2026-12-31')
  assert.equal(m.staffFileName(range), 'staff-report-2026-12-01-to-2026-12-31.xlsx')
  assert.deepEqual(m.staffExportBody(range, '', null), { from: '2026-12-01', to: '2026-12-31', userId: null })
  assert.deepEqual(m.staffExportBody(range, 'y', rows.slice(0, 2)), { from: '2026-12-01', to: '2026-12-31', userId: 'y', rowIds: ['1', '2'] })
})

test('the Monthly statement lists the Staff report as its own view', () => {
  const screen = readFileSync(new URL('../src/features/reports/monthly-statement.tsx', import.meta.url), 'utf8')
  assert.match(screen, /view === 'staff-report'\) return <StaffReport/)
})
