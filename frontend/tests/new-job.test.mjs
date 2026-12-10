import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(...relatives) {
  const parts = await Promise.all(relatives.map(async (relative) => (await readFile(new URL(relative, import.meta.url), 'utf8')).replace(/^import .*$/gm, '')))
  const { outputText } = ts.transpileModule(parts.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}

const f = await load(
  '../src/features/clients/client-search.ts', '../src/features/clients/client-label.ts', '../src/features/jobs/job-search.ts',
  '../src/features/jobs/job-form.ts', '../src/features/jobs/country-currency.ts', '../src/features/jobs/new-job.ts',
)

const designations = [
  { id: 'd1', title: 'Welder (6G)' },
  { id: 'd2', title: 'cook' },
  { id: 'd3', title: 'Cook ' },
  { id: 'd4', title: 'Electrician' },
  { id: 'd5', title: '   ' },
]
const orders = [
  { designationId: 'd1', companyId: 'co1', status: 'open' },
  { designationId: 'd1', companyId: 'co1', status: 'closed' },
  { designationId: 'd1', companyId: 'co2', status: 'on_hold' },
  { designationId: 'd2', companyId: 'co3', status: 'filled' },
  { designationId: 'd3', companyId: 'co4', status: 'open' },
]
const option = (companyId, company, extra = {}) => ({ companyId, clientId: `cl-${companyId}`, company, contact: '', country: '', city: '', jobs: 0, clientJobs: 0, ...extra })
const options = [option('co1', 'Gulf Build'), option('co2', 'Kerala Foods'), option('co3', 'Zed Marine'), option('co4', 'Doha Hotels')]

test('the title box lists each saved title once, A to Z, with how many clients already have a job with it', () => {
  const choices = f.titleChoices(designations, orders)
  assert.deepEqual(choices.map((c) => [c.id, c.title, c.clients]), [['d2', 'cook', 2], ['d4', 'Electrician', 0], ['d1', 'Welder (6G)', 2]])
  assert.equal(f.clientsLabel(0), 'No clients yet')
  assert.equal(f.clientsLabel(1), '1 client')
  assert.equal(f.clientsLabel(4), '4 clients')
})

test('the dialog asks for a title of up to 160 characters, in plain English', () => {
  assert.equal(f.titleProblem('   '), 'Enter or choose the job title.')
  assert.equal(f.titleProblem('x'.repeat(161)), 'A job title can have up to 160 characters.')
  assert.equal(f.titleProblem(`  ${'x'.repeat(160)}  `), '')
  assert.equal(f.titleProblem('Cook'), '')
})

test('the line under the title says whether the title is saved and who uses it, or that it is new', () => {
  const choices = f.titleChoices(designations, orders)
  assert.equal(f.titleHint('', choices), '')
  assert.equal(f.titleHint('  WELDER   (6g) ', choices), 'A saved job title. 2 clients have a job with it.')
  assert.equal(f.titleHint('electrician', choices), 'A saved job title. No client has a job with it yet.')
  assert.equal(f.titleHint('  Pipe   fitter ', choices), '“Pipe fitter” is a new job title. It is added when the job is created.')
  assert.equal(f.titleHint('x'.repeat(161), choices), '')
  assert.equal(f.titleHint('Rigger', [{ id: 'r', title: 'Rigger', clients: 1 }]), 'A saved job title. 1 client has a job with it.')
})

test('every saved record of the same title counts', () => {
  assert.deepEqual([...f.sameTitleIds(' COOK', designations)].sort(), ['d2', 'd3'])
  assert.deepEqual([...f.sameTitleIds('', designations)], [])
  assert.deepEqual([...f.sameTitleIds('Pipe fitter', designations)], [])
})

test('the Client field: a client with an open or on-hold job of this title is taken; a filled or closed one does not stop a new job', () => {
  const state = (title, created) => Object.fromEntries(f.clientChoices(options, orders, f.sameTitleIds(title, designations), created).map((c) => [c.option.companyId, c.state]))
  assert.deepEqual(state('Welder (6G)'), { co1: 'taken', co2: 'taken', co3: 'free', co4: 'free' })
  assert.deepEqual(state('cook'), { co1: 'free', co2: 'free', co3: 'free', co4: 'taken' })
  assert.deepEqual(state('Pipe fitter'), { co1: 'free', co2: 'free', co3: 'free', co4: 'free' })
  assert.deepEqual(state('Pipe fitter', new Set(['co3'])), { co1: 'free', co2: 'free', co3: 'created', co4: 'free' })
  assert.equal(f.isLiveJob('open'), true)
  assert.equal(f.isLiveJob('on_hold'), true)
  assert.equal(f.isLiveJob('filled'), false)
  assert.equal(f.isLiveJob('closed'), false)
})

test('only the ticked clients still free get a job, once each, in the order they were ticked', () => {
  const choices = f.clientChoices(options, orders, f.sameTitleIds('Welder (6G)', designations), new Set(['co4']))
  assert.deepEqual(f.pendingClients(['co3', 'co1', 'co4', 'co3', 'gone'], choices), ['co3'])
  assert.deepEqual(f.pendingClients([], choices), [])
  const fresh = f.clientChoices(options, orders, new Set())
  assert.deepEqual(f.pendingClients(['co4', 'co2', 'co4'], fresh), ['co4', 'co2'])
})

test('a client is described by its contact and country', () => {
  assert.equal(f.clientSubline({ contact: 'Khalid Rahman', country: 'United Arab Emirates' }), 'Khalid Rahman · United Arab Emirates')
  assert.equal(f.clientSubline({ contact: '', country: 'Qatar' }), 'Qatar')
  assert.equal(f.clientSubline({ contact: '', country: '' }), '')
})

test('the dialog hands the title (and the client it was started from) to the create page, and the page reads them back', () => {
  assert.equal(f.newJobPath('  Welder  (6G) '), '/orders/new?title=Welder+%286G%29')
  assert.equal(f.newJobPath('Cook & Chef', 'co 1'), '/orders/new?title=Cook+%26+Chef&client=co+1')
  assert.deepEqual(f.newJobDraft('?title=Cook+%26+Chef&client=co+1'), { title: 'Cook & Chef', companyId: 'co 1' })
  assert.deepEqual(f.newJobDraft('?title=%20%20Cook%20%20'), { title: 'Cook', companyId: '' })
  assert.deepEqual(f.newJobDraft(''), { title: '', companyId: '' })
})

test('each client\'s job takes what was typed; a blank place becomes that client\'s country, city and currency', () => {
  const codes = { 'United Arab Emirates': 'AE', Qatar: 'QA', India: 'IN' }
  const defaults = { currencyChosen: false, offered: ['AED', 'INR'], codeOf: (country) => codes[country] ?? null, properCountry: (typed) => (typed === 'UAE' ? 'United Arab Emirates' : typed) }
  const base = { companyId: '', designationId: 'd1', openings: 4, country: '', city: '', salary: 1500, currency: 'INR', status: 'open' }
  assert.deepEqual(f.newJobPayload(base, option('co1', 'Gulf Build', { country: 'UAE', city: '  Dubai   Marina ' }), defaults), {
    ...base, companyId: 'co1', country: 'United Arab Emirates', city: 'Dubai Marina', currency: 'AED',
  })
  assert.equal(f.newJobPayload(base, option('co4', 'Doha Hotels', { country: 'Qatar' }), defaults).currency, 'INR', 'QAR is not offered: the form\'s currency')
  assert.equal(f.newJobPayload(base, option('co1', 'Gulf Build', { country: 'UAE' }), { ...defaults, currencyChosen: true }).currency, 'INR', 'a currency picked by hand stays')
  const blank = f.newJobPayload(base, option('co2', 'Kerala Foods'), defaults)
  assert.deepEqual([blank.companyId, blank.country, blank.city, blank.currency, blank.openings], ['co2', '', '', 'INR', 4])
  const typed = { ...base, country: 'Qatar', city: 'Doha', currency: 'AED' }
  assert.deepEqual(f.newJobPayload(typed, option('co1', 'Gulf Build', { country: 'UAE', city: 'Dubai' }), defaults), { ...typed, companyId: 'co1' }, 'a place typed in the form applies to every job')
})

test('jobs are created a few at a time, every result comes back in order and a failure never stops the rest', async () => {
  let running = 0
  let most = 0
  const results = await f.settleLimited([1, 2, 3, 4, 5, 6, 7], 3, async (n) => {
    running += 1
    most = Math.max(most, running)
    await new Promise((resolve) => setTimeout(resolve, n % 3))
    running -= 1
    if (n === 4) throw new Error('no')
    return n * 10
  })
  assert.equal(most, 3)
  assert.deepEqual(results.map((r) => r.status === 'fulfilled' ? r.value : r.reason.message), [10, 20, 30, 'no', 50, 60, 70])
  assert.deepEqual(await f.settleLimited([], 3, async () => 1), [])
})

test('a partial failure names the clients and says what happens next', () => {
  assert.equal(f.partialMessage(0, ['Gulf Build']), 'The job for Gulf Build could not be created. The reason is under the client. Try again when it is sorted.')
  assert.equal(f.partialMessage(0, ['A', 'B']), 'The jobs for A and B could not be created. The reason is under each client. Try again when it is sorted.')
  assert.equal(f.partialMessage(1, ['A', 'B', 'C']), '1 job was created. The jobs for A, B and C could not be created. Try again, or Cancel to keep the job already created.')
  assert.equal(f.partialMessage(2, ['A', 'B', 'C', 'D', 'E']), '2 jobs were created. The jobs for A, B and 3 more could not be created. Try again, or Cancel to keep the jobs already created.')
})

test('after creating: one job opens on its own page; several are listed together and lit up', () => {
  assert.equal(f.createdMessage(1), 'Job created')
  assert.equal(f.createdMessage(3), '3 jobs created')
  assert.deepEqual(f.afterCreate('Cook', ['o1']), { to: '/orders/o1' })
  assert.deepEqual(f.afterCreate('  Welder  (6G) ', ['o1', 'o2']), { to: '/jobs?q=Welder%20(6G)', state: { newJobIds: ['o1', 'o2'] } })
})
