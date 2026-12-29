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
const a = await load('../src/features/reports/report-ask-model.ts')

const CLIENTS = ['Al Noor Contracting', 'Google Systems LLC', 'Gulf Star Hospital']
const ask = (text) => a.understand(text, CLIENTS)

test('the owner\'s questions: passport to be collected, visa in progress, all client wise', () => {
  assert.deepEqual(ask('List passport to be collect ?'), { kind: 'list', stages: [7], travelled: false, client: '', title: 'Waiting for passport' })
  assert.deepEqual(ask('List of visa in progress ?').stages, [10])
  assert.equal(ask('All client wise').kind, 'clients')
  assert.equal(ask('client wise').kind, 'clients')
  assert.equal(ask('clients').kind, 'clients')
})

test('every stage by its words, spelling slips forgiven', () => {
  const stages = (text) => ask(text)?.stages
  assert.deepEqual(stages('prescreening'), [1])
  assert.deepEqual(stages('cv to forward'), [2])
  assert.deepEqual(stages('interview'), [3, 4])
  assert.deepEqual(stages('interview to be scheduled'), [3])
  assert.deepEqual(stages('interview result'), [4])
  assert.deepEqual(stages('signed offer'), [5])
  assert.deepEqual(stages('advance amount pending'), [6])
  assert.deepEqual(stages('pasport'), [7])
  assert.deepEqual(stages('medicle'), [8])
  assert.deepEqual(stages('medcial'), [8])   // two letters swapped
  assert.deepEqual(stages('pcc'), [9])
  assert.deepEqual(stages('vissa'), [10])
  assert.deepEqual(stages('google review'), [11])
  assert.deepEqual(stages('stamping'), [12])
  assert.deepEqual(stages('air ticket pending'), [13])
  assert.deepEqual(stages('passport and visa'), [7, 10])
  assert.equal(ask('travelled').travelled, true)
  assert.deepEqual(ask('current process'), { kind: 'list', stages: [], travelled: false, client: '', title: 'Current process' })
  // "progress" is not "process": "visa in progress" is the visa list, not all of Current process
  assert.equal(ask('medical in progress').title, 'Medical in progress')
})

test('a client in the question narrows to it; its own words are not topics', () => {
  assert.deepEqual(ask('Al Noor visa'), { kind: 'list', stages: [10], travelled: false, client: 'Al Noor Contracting', title: 'Waiting for visa · Al Noor Contracting' })
  assert.deepEqual(ask('noor passport').client, 'Al Noor Contracting')
  const google = ask('google systems')
  assert.equal(google.client, 'Google Systems LLC')
  assert.deepEqual(google.stages, [])   // Google the client, not Google review
  assert.equal(google.title, 'Current process · Google Systems LLC')
  assert.equal(ask('gulf star medical').client, 'Gulf Star Hospital')
})

test('nothing understood: null, so the bar offers the ready questions', () => {
  assert.equal(ask('hello there'), null)
  assert.equal(ask('   '), null)
})

const row = (over) => ({ candidateId: over.id, client: 'Al Noor Contracting', clientId: 'c1', stageNo: 7, travelled: false, ...over })
const current = [row({ id: 'a', stageNo: 7 }), row({ id: 'b', stageNo: 10 }), row({ id: 'c', stageNo: 10, client: 'Gulf Star Hospital' }),
  row({ id: 'd', stageNo: 1, client: '' }), row({ id: 'e', stageNo: 12 })]
const travelled = [row({ id: 't1', stageNo: 13, travelled: true }), row({ id: 't2', stageNo: 13, travelled: true, client: 'Gulf Star Hospital' })]

test('the rows of an answer: the asked stages, Travelled, or the whole Current process; then the client', () => {
  const ids = (answer) => a.answerRows(answer, current, travelled).map(r => r.candidateId)
  assert.deepEqual(ids(ask('visa')), ['b', 'c'])
  assert.deepEqual(ids(ask('Al Noor visa')), ['b'])
  assert.deepEqual(ids(ask('travelled')), ['t1', 't2'])
  assert.deepEqual(ids(ask('current process')), ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(ids(ask('gulf star')), ['c'])
})

test('all client wise: the candidates themselves by name, grouped by client, No client yet last, each client in stage order', () => {
  const rows = a.clientWiseRows([...current].reverse())
  assert.deepEqual(rows.map(r => r.candidateId), ['a', 'b', 'e', 'c', 'd'])
  assert.equal(a.clientCount(rows), 3)
})

test('suggestions follow what is typed; the screen sits above the Reports tabs', async () => {
  assert.equal(a.suggestionsFor('', CLIENTS).length, a.SUGGESTIONS.length)
  assert.deepEqual(a.suggestionsFor('visa', CLIENTS), ['Visa in progress'])
  assert.deepEqual(a.suggestionsFor('gulf', CLIENTS), ['Gulf Star Hospital'])
  // in the Reports heading row, beside the title, on every tab; the answer opens in the slot under the heading
  const header = await read('../src/features/daily-report/reports-header.tsx')
  assert.match(header, /<PageHeader title="Reports" actions=\{<><ReportAsk slot=\{slot\} \/>\{actions\}<\/>\} \/>/)
  assert.match(header, /<div ref=\{setSlot\} className="ra-slot" \/>/)
  const ui = await read('../src/features/reports/report-ask.tsx')
  assert.match(ui, /\/reports\/client-status\?process=current/)
  assert.match(ui, /\/reports\/client-status\?travelled=true/)
  assert.match(ui, /ExcelButton/)
  assert.match(ui, /CLIENT_STATUS_COLUMNS\.map/)   // exactly the Task report's columns
  assert.doesNotMatch(ui, /Recruiter|ra-count/)     // no extra column, no count table
})
