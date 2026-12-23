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
  activityId: 'event:1', activityKind: 'Stage completed', completion: true, movementDay: '2026-12-03', stageLabel: 'Visa received', doc: '', status: '', remarks: '', ref: 'FT', originalPassport: 'Recd', offer: '22.10.26', signedOffer: 'Recd', visa: 'Recd', stageNo: 11, travelled: false, ...over,
})

test('the headings are the recruiter sheet, in order, with an activity date', async () => {
  const sheet = ['S.No', 'DOC', 'Client', 'Candidate', 'Passport', 'Job title', 'Agency', 'Recruiter', 'Activity', 'Stage', 'Status', 'Activity date', 'Remarks']
  assert.deepEqual(m.CLIENT_STATUS_HEADER, sheet)
  const sample = row()
  for (const column of m.CLIENT_STATUS_COLUMNS) assert.ok(column.key in sample, column.key)
  assert.equal(m.cellText(sample, 'movementDay'), '2026-12-03')
  assert.equal(m.cellText(row({ movementDay: null }), 'movementDay'), '')
})

test('the query sends only the chosen client, job, recruiter and stage', () => {
  assert.equal(m.clientStatusPath(m.EMPTY_CLIENT_STATUS_FILTERS), '/reports/client-status?process=history')
  assert.equal(m.clientStatusPath({ clientId: 'acme', orderId: 'o 1', ownerId: '' }), '/reports/client-status?process=history&clientId=acme&orderId=o+1')
  assert.equal(m.clientStatusPath({ clientId: '', orderId: '', ownerId: 'u2', stage: '3' }), '/reports/client-status?process=history&ownerId=u2&stage=3')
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
  assert.equal(m.toggleCard('visas', 'selected'), 'selected')
  assert.equal(m.countRows([...rows, row({ completion: false, offer: '', signedOffer: '', originalPassport: '', visa: '' })]).selected, 3)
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

test('history requests support all stages, dates, and undated travel', () => {
  for (let stage = 1; stage <= 13; stage++) {
    const path = m.clientStatusPath({ ...m.EMPTY_CLIENT_STATUS_FILTERS, stage: String(stage), from: '2026-12-01', to: '2026-12-31' })
    assert.match(path, new RegExp(`stage=${stage}&from=2026-12-01&to=2026-12-31$`))
  }
  assert.equal(m.clientStatusPath({ ...m.EMPTY_CLIENT_STATUS_FILTERS, travelled: true }), '/reports/client-status?process=history&travelled=true')
  const events = [row(), row({ activityId: 'travel:1', travelled: true, movementDay: null, stageLabel: 'Departure' })]
  assert.deepEqual(m.searchRows(events, 'visa received').map(event => event.activityId), ['event:1'])
  assert.deepEqual(m.searchRows(events, 'travelled').map(event => event.activityId), ['travel:1'])
})

test('legacy bookmarks forward only with statement access, and activity exports the table view', async () => {
  const tabs = await load('../src/features/reports/report-tabs.ts')
  const old = new URLSearchParams('tab=client-status')
  assert.ok(!tabs.pageTabs(true).some(tab => tab.key === 'client-status'))
  assert.equal(tabs.pageTabFromParams(old, false, false), 'daily')
  assert.equal(tabs.candidateActivityRedirect(old, false), null)
  assert.equal(tabs.candidateActivityRedirect(old, true).toString(), 'tab=statement&view=candidate-activity')
  const statement = await read('../src/features/reports/monthly-statement.tsx')
  assert.match(statement, /<ClientStatusReport initialDates=\{range \?\?/)
  const screen = await read('../src/features/reports/client-status.tsx')
  assert.match(screen, /rowKey=\{row => row.candidateId\}/)
  assert.doesNotMatch(screen, /serial=\{false\}/)
  assert.match(screen, /dataTableExcel\(excelFileName\('Candidate activity'\), COLUMNS, view\.rows\(\)/)
  assert.match(screen, /setFilters\(EMPTY_CLIENT_STATUS_FILTERS\)/)
})


test('the table keeps one row per candidate after matching the chosen activity', () => {
  const recent = row({ activityId: 'recent', offer: '' })
  const olderOffer = row({ activityId: 'older', movementDay: '2026-12-01' })
  const otherCandidate = row({ activityId: 'another', candidateId: 'c2', offer: '' })
  const events = [recent, olderOffer, otherCandidate]

  assert.deepEqual(m.latestCandidateRows(events), [recent, otherCandidate])
  assert.deepEqual(m.latestCandidateRows(m.rowsForCard(events, 'offers')), [olderOffer])
  assert.equal(m.countRows(events).selected, 3)
})
