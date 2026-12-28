import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(relative) {
  const source = await readFile(new URL(relative, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}
const read = (relative) => readFile(new URL(relative, import.meta.url), 'utf8')

const m = await load('../src/features/reports/client-status-model.ts')
const row = (over = {}) => ({
  sNo: 1, applicationId: 'a1', candidateId: 'c1', orderId: 'o1', clientId: 'acme', client: 'Acme Test', orderRef: '', ownerId: 'u1', owner: 'Staff',
  name: 'JAYAPRAKASH', position: 'ELECTRICAL FOREMAN', passportNo: 'X3565434', passportExpiry: '06.03.2034', dob: '24.12.1990', contact: '9940502762',
  doc: '', status: '', remarks: '', ref: 'FT', originalPassport: 'Recd', offer: '22.10.26', signedOffer: 'Recd', visa: 'Recd', stageNo: 11, travelled: false, ...over,
})

test('the headings are the recruiter sheet, in order, and the server writes the same ones', async () => {
  const sheet = ['S.No', 'DOC', 'Client', 'Candidate', 'Passport', 'Job title', 'Agency', 'Status', 'Remarks']
  assert.deepEqual(m.CLIENT_STATUS_HEADER, sheet)
  const sample = row()
  for (const column of m.CLIENT_STATUS_COLUMNS) assert.ok(column.key in sample, column.key)
  const service = await read('../../backend/app/services/client_status.py')
  const header = service.match(/^COLUMNS = \(([^)]*)\)/m)[1].split(',').map(part => part.trim().replace(/^"|"$/g, '')).filter(Boolean)
  assert.deepEqual(header, sheet)
})

test('the query sends only the chosen client, job, recruiter and stage', () => {
  assert.equal(m.clientStatusPath(m.EMPTY_CLIENT_STATUS_FILTERS), '/reports/client-status?process=current')
  assert.equal(m.clientStatusPath({ clientId: 'acme', orderId: 'o 1', ownerId: '' }), '/reports/client-status?process=current&clientId=acme&orderId=o+1')
  assert.equal(m.clientStatusPath({ clientId: '', orderId: '', ownerId: 'u2', stage: '3' }), '/reports/client-status?process=current&ownerId=u2&stage=3')
})

test('the Job picker offers the chosen client\'s orders', () => {
  const orders = [{ id: 'o1', label: 'Foreman', clientId: 'acme' }, { id: 'o2', label: 'Welder', clientId: 'beta' }]
  assert.deepEqual(m.ordersFor(orders, '').map(o => o.id), ['o1', 'o2'])
  assert.deepEqual(m.ordersFor(orders, 'beta').map(o => o.id), ['o2'])
})

test('the cards count filled cells; a click keeps the rows that have it and a second click clears it', () => {
  const rows = [row(), row({ applicationId: 'a2', originalPassport: '', visa: '', signedOffer: '' }), row({ applicationId: 'a3', offer: '', signedOffer: '', originalPassport: '', visa: '' })]
  assert.deepEqual(m.countRows(rows), { selected: 3, offers: 2, signedOffers: 1, passports: 1, visas: 1 })
  assert.deepEqual(m.rowsForCard(rows, 'offers').map(r => r.applicationId), ['a1', 'a2'])
  assert.deepEqual(m.rowsForCard(rows, 'visas').map(r => r.applicationId), ['a1'])
  assert.equal(m.rowsForCard(rows, 'selected').length, 3)
  assert.equal(m.rowsForCard(rows, null).length, 3)
  assert.equal(m.toggleCard(null, 'visas'), 'visas')
  assert.equal(m.toggleCard('visas', 'visas'), null)
  assert.equal(m.toggleCard('visas', 'passports'), 'passports')
  assert.equal(m.toggleCard('visas', 'selected'), null)
})

test('the search finds a name, passport or ref, and a phone typed with spaces', () => {
  const rows = [row(), row({ applicationId: 'a2', name: 'Other Person', passportNo: 'M1234567', contact: '98765 43210', ref: 'Email' })]
  assert.deepEqual(m.searchRows(rows, '  jaya ').map(r => r.applicationId), ['a1'])
  assert.deepEqual(m.searchRows(rows, 'm1234567').map(r => r.applicationId), ['a2'])
  assert.deepEqual(m.searchRows(rows, '9876543').map(r => r.applicationId), ['a2'])
  assert.deepEqual(m.searchRows(rows, 'ft').map(r => r.applicationId), ['a1'])
  assert.equal(m.searchRows(rows, '').length, 2)
  assert.equal(m.cellText(row({ offer: null }), 'offer'), '')
})

test('Client status is the Task report, its table has S.No and an Excel file of the rows on screen, and recruiters get no Recruiter picker', async () => {
  const tabs = await load('../src/features/reports/report-tabs.ts')
  assert.ok(!tabs.pageTabs(true).some(tab => tab.key === 'client-status'))
  assert.equal(tabs.candidateActivityRedirect(new URLSearchParams('tab=client-status')).toString(), '')
  const statement = await read('../src/features/reports/monthly-statement.tsx')
  assert.doesNotMatch(statement, /ClientStatusReport/)
  const task = await read('../src/features/reports/task-report.tsx')
  assert.match(task, /<ClientStatusReport title="Task report" taskReport \/>/)
  const screen = await read('../src/features/reports/client-status.tsx')
  assert.match(screen, /<DataTable /)
  assert.doesNotMatch(screen, /serial=\{false\}/)                 // S.No stays on
  assert.match(screen, /title = 'Client status'/)
  assert.match(screen, /dataTableExcel\(excelFileName\(title\), COLUMNS, view\.rows\(\)/)
  assert.match(screen, /\{admin && <label className="rm-filter">\s*<span>Recruiter<\/span>/)
  const css = await read('../src/styles/client-status.css')
  assert.match(css, /min-width: 0; max-width: 100%/)                // nothing pushes the page wider than a phone
})
