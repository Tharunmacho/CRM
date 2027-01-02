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
const core = (q) => q && ({ kind: q.kind, stages: q.stages, travelled: q.travelled, client: q.client, owner: q.owner, position: q.position, group: q.group, search: q.search, title: q.title })

test('the owner\'s questions: passport to be collected, visa in progress, all client wise', () => {
  assert.deepEqual(core(ask('List passport to be collect ?')), { kind: 'list', stages: [7], travelled: false, client: '', owner: '', position: '', group: '', search: [], title: 'Waiting for passport' })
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
  assert.deepEqual(core(ask('current process')), { kind: 'list', stages: [], travelled: false, client: '', owner: '', position: '', group: '', search: [], title: 'Current process' })
  // "progress" is not "process": "visa in progress" is the visa list, not all of Current process
  assert.equal(ask('medical in progress').title, 'Medical in progress')
})

test('a client in the question narrows to it; its own words are not topics', () => {
  assert.deepEqual(core(ask('Al Noor visa')), { kind: 'list', stages: [10], travelled: false, client: 'Al Noor Contracting', owner: '', position: '', group: '', search: [], title: 'Waiting for visa · Al Noor Contracting' })
  assert.deepEqual(ask('noor passport').client, 'Al Noor Contracting')
  const google = ask('google systems')
  assert.equal(google.client, 'Google Systems LLC')
  assert.deepEqual(google.stages, [])   // Google the client, not Google review
  assert.equal(google.title, 'Current process · Google Systems LLC')
  assert.equal(ask('gulf star medical').client, 'Gulf Star Hospital')
})

test('nothing understood: only filler words give null; any other word is searched in the rows', () => {
  assert.equal(ask('   '), null)
  assert.equal(ask('of the to'), null)
  assert.equal(ask('show me the list').title, 'Current process')
  assert.deepEqual(ask('hello world').search, ['hello', 'world'])
})

const NAMES = { recruiters: ['Yuvaraj', 'Srivathsala', 'Sangeetha Ramesh'], positions: ['Welder', 'Captain', 'Commis Chef'] }
const say = (text) => a.understand(text, CLIENTS, NAMES)

test('any question: a recruiter, a job title, grouping and searched words, in any order, spelling slips forgiven', () => {
  const q = say('Passport to be collected yuvaraj')
  assert.deepEqual([q.stages, q.owner, q.search], [[7], 'Yuvaraj', []])
  const c = say('list of clients collected by yuvraj')           // "collected by" names the recruiter, not the passport stage
  assert.deepEqual([c.kind, c.group, c.owner, c.stages], ['clients', 'client', 'Yuvaraj', []])
  // "clients" is not the client Climents (one letter off): the question's own words must match a name exactly
  assert.equal(a.understand('list of clients collected by yuvaraj', [...CLIENTS, 'Climents'], NAMES).client, '')
  const w = say('welder visa recruiter wise')
  assert.deepEqual([w.position, w.stages, w.group], ['Welder', [10], 'recruiter'])
  assert.equal(say('Sangeetha al noor medical').owner, 'Sangeetha Ramesh')
  assert.equal(say('Sangeetha al noor medical').client, 'Al Noor Contracting')
  assert.equal(say('stage wise srivathsala').group, 'stage')
  assert.equal(say('job wise').group, 'job')
  assert.equal(say('visa staff').group, '')                               // grouping needs "wise" or "by"
  assert.deepEqual(say('ravi kumar').search, ['ravi', 'kumar'])       // a candidate's name
  assert.deepEqual(say('T1234567').search, ['t1234567'])              // a passport number
  assert.deepEqual(say('how many travelled by yuvaraj').stages, [])
  assert.equal(say('how many travelled by yuvaraj').travelled, true)
})

test('the rows: the recruiter, the job title and the searched words narrow; a search alone looks at the travelled too; groups sort', () => {
  const rows = [row({ id: 'a', owner: 'Yuvaraj', position: 'Welder', name: 'Ravi Kumar', stageNo: 7 }), row({ id: 'b', owner: 'Srivathsala', position: 'Captain', name: 'Arun', stageNo: 10 }),
    row({ id: 'c', owner: 'Yuvaraj', position: 'Captain', name: 'Mani', stageNo: 10, client: 'Gulf Star Hospital' })]
  const flown = [row({ id: 't', owner: 'Yuvaraj', position: 'Welder', name: 'Ravi Shankar', stageNo: 13, travelled: true })]
  const ids = (text) => a.answerRows(say(text), rows, flown).map(r => r.candidateId)
  assert.deepEqual(ids('yuvaraj'), ['a', 'c'])
  assert.deepEqual(ids('yuvaraj visa'), ['c'])
  assert.deepEqual(ids('captain'), ['b', 'c'])
  assert.deepEqual(ids('ravi'), ['a', 't'])
  assert.deepEqual(ids('ravi kumar'), ['a'])
  assert.deepEqual(ids('travelled yuvaraj'), ['t'])
  assert.deepEqual(ids('recruiter wise'), ['b', 'a', 'c'])
  assert.deepEqual(ids('clients by yuvaraj'), ['a', 'c'])
  const names = a.namesOf([...rows, ...flown], ['Sangeetha'])
  assert.deepEqual(names.recruiters, ['Sangeetha', 'Srivathsala', 'Yuvaraj'])
  assert.deepEqual(names.positions, ['Captain', 'Welder'])
  assert.ok(a.suggestionsFor('yuv', CLIENTS, 8, NAMES).includes('Yuvaraj'))
  assert.ok(a.suggestionsFor('passport yuv', CLIENTS, 8, NAMES).includes('passport Yuvaraj'))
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
  assert.doesNotMatch(ui, /ra-count/)
  // the candidates in exactly the Task report's columns; a grouped answer adds its count table above them
  assert.match(ui, /const COLUMNS: Column<ClientStatusRow>\[\] = CLIENT_STATUS_COLUMNS\.map/)
  assert.match(ui, /\{!loading && group && <GroupTable /)
})

const TODAY = '2027-01-02'
const Q = (text) => a.understand(text, CLIENTS, { ...NAMES, agencies: ['Sri Balaji Agency', 'Direct'] }, TODAY)

test('as many combinations as the rows allow: documents, periods, expiry, age, stage numbers, several names, except, no client', () => {
  assert.deepEqual(Q('visa received').docs, { visa: true }); assert.deepEqual(Q('visa received').stages, [])
  assert.deepEqual(Q('no signed offer yuvaraj').docs, { signedOffer: false }); assert.equal(Q('no signed offer yuvaraj').owner, 'Yuvaraj')
  assert.deepEqual(Q('passport not received').docs, { passport: false })
  assert.deepEqual(Q('original passport recd al noor').docs, { passport: true })
  assert.deepEqual(Q('advance missing').docs, { advance: false })
  assert.deepEqual(Q('Passport to be collected yuvaraj').docs, {})            // still the passport stage
  assert.deepEqual(Q('Passport to be collected yuvaraj').stages, [7])
  assert.deepEqual(Q('travelled this month').period, { from: '2027-01-01', to: '2027-01-02', label: 'this month' })
  assert.equal(Q('travelled last month').period.label, 'December 2026')
  assert.equal(Q('travelled in december').period.from, '2026-12-01')      // a month without a year: the latest one
  assert.equal(Q('nov 2026 visa').period.to, '2026-11-30')
  assert.deepEqual(Q('from 01.12.2026 to 15.12.2026').period, { from: '2026-12-01', to: '2026-12-15', label: '01.12.2026 to 15.12.2026' })
  assert.deepEqual(Q('from 01.12.2026 to 15.12.2026').search, [])
  assert.equal(Q('may I see visa').period, null)                          // "may" alone is not May
  assert.deepEqual(Q('passport expiring').expiry, { expired: false, months: 6 })
  assert.deepEqual(Q('passport expiring in 3 months').expiry, { expired: false, months: 3 })
  assert.deepEqual(Q('passport expired').expiry, { expired: true, months: 0 }); assert.deepEqual(Q('passport expired').stages, [])
  assert.deepEqual(Q('age above 40').age, { min: 41, max: 200 })
  assert.deepEqual(Q('age 25 to 35 welder').age, { min: 25, max: 35 })
  assert.deepEqual(Q('stage 7').stages, [7])
  assert.deepEqual(Q('stages 5 to 8').stages, [5, 6, 7, 8])
  assert.deepEqual(Q('after visa').stages, [11, 12, 13])
  assert.deepEqual(Q('before medical').stages, [1, 2, 3, 4, 5, 6, 7])
  assert.deepEqual(Q('yuvaraj and srivathsala visa').owners.sort(), ['Srivathsala', 'Yuvaraj'])
  assert.deepEqual(Q('except yuvaraj').without.owners, ['Yuvaraj'])
  assert.deepEqual(Q('except yuvaraj and srivathsala').without.owners.sort(), ['Srivathsala', 'Yuvaraj'])
  assert.deepEqual(Q('all except visa').without.stages, [10])
  assert.equal(Q('not travelled').travelled, false)
  assert.equal(Q('no client').noClient, true); assert.equal(Q('no client').group, '')
  assert.equal(Q('no job title').noJob, true)
  assert.deepEqual(Q('yuva').owners, ['Yuvaraj'])                           // half typed
  assert.deepEqual(Q('sri balaji').agencies, ['Sri Balaji Agency'])
  assert.equal(Q('agency wise').group, 'agency')
  assert.equal(Q('travelled month wise').group, 'month')
  assert.equal(Q('everyone yuvaraj').everyone, true)
  const incl = Q('all candidates of yuvaraj including travelled')
  assert.deepEqual([incl.everyone, incl.travelled, incl.title], [true, false, 'Everyone · Yuvaraj'])
  assert.deepEqual(Q('srivats').owners, ['Srivathsala'])               // half typed, with a slip
})

test('the rows of the new combinations, and the count table of a grouped answer', () => {
  const r = (over) => row({ owner: 'Yuvaraj', position: 'Welder', originalPassport: '', offer: '', signedOffer: '', visa: '', advanceMissing: false, movementDay: '2026-12-20', movementMonth: '2026-12', passportExpiry: '01.03.2027', dob: '01.01.1990', ref: '', ...over })
  const cur = [r({ id: 'a', stageNo: 11, visa: 'Recd', signedOffer: 'Recd' }), r({ id: 'b', stageNo: 6, advanceMissing: true, owner: 'Srivathsala', dob: '01.01.1980', passportExpiry: '01.12.2026' }),
    r({ id: 'c', stageNo: 2, client: '', movementDay: '2027-01-02', movementMonth: '2027-01', ref: 'Direct' })]
  const flown = [r({ id: 't', stageNo: 13, travelled: true, movementDay: '2026-12-05' }), r({ id: 'u', stageNo: 13, travelled: true, movementDay: '2027-01-01', movementMonth: '2027-01' })]
  const ids = (text) => a.answerRows(Q(text), cur, flown, TODAY).map(x => x.candidateId)
  assert.deepEqual(ids('visa received'), ['a'])
  assert.deepEqual(ids('no signed offer'), ['b', 'c'])
  assert.deepEqual(ids('advance missing'), ['b'])
  assert.deepEqual(ids('advance paid'), ['a'])                             // c is before stage 6: neither
  assert.deepEqual(ids('travelled this month'), ['u'])
  assert.deepEqual(ids('travelled december'), ['t'])
  assert.deepEqual(ids('passport expired'), ['b'])
  assert.deepEqual(ids('passport expiring'), ['a', 'c'])
  assert.deepEqual(ids('age above 40'), ['b'])
  assert.deepEqual(ids('after visa'), ['a'])
  assert.deepEqual(ids('except yuvaraj'), ['b'])
  assert.deepEqual(ids('no client'), ['c'])
  assert.deepEqual(ids('direct'), ['c'])
  assert.deepEqual(ids('everyone'), ['a', 'b', 'c', 't', 'u'])
  assert.deepEqual(ids('today'), ['c'])
  assert.deepEqual(a.groupCounts(a.answerRows(Q('stage wise'), cur, flown, TODAY), 'stage').map(g => `${g.label}:${g.count}`), ['2. CV to be forwarded to client:1', '6. Waiting for advance:1', '11. Waiting for Google review:1'])
  assert.deepEqual(a.groupCounts(a.answerRows(Q('travelled month wise'), cur, flown, TODAY), 'month').map(g => g.label), ['December 2026', 'January 2027'])
})
