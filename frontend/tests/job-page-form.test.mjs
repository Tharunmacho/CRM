import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(...relatives) {
  const parts = await Promise.all(relatives.map(async (relative) => (await readFile(new URL(relative, import.meta.url), 'utf8')).replace(/^import .*$/gm, '')))
  const { outputText } = ts.transpileModule(parts.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}

const f = await load('../src/features/clients/client-search.ts', '../src/features/clients/client-label.ts', '../src/features/jobs/job-search.ts', '../src/features/jobs/job-form.ts')

const welder = { id: 'd1', title: 'Welder (6G)', category: 'Trades', description: 'Pipe welding', requiredSkills: ['TIG', 'MIG'], minExperience: 3 }
const cook = { id: 'd2', title: 'Cook', category: null, description: 'Hotel kitchen', requiredSkills: ['Baking'], minExperience: 1 }
const designations = [welder, cook]
const order = {
  companyId: 'co1', openings: 3, country: 'UAE', city: 'Dubai', salary: 1200.5, currency: 'AED', benefits: ['Food', 'Visa'], contractPeriod: '2 years',
  interviewDate: '2026-12-20', deadline: '2026-12-31', status: 'open', ageRequirement: '21–45 years', genderRequirement: null,
}

test('the job page opens a saved job with its own terms and its title\'s shared requirements', () => {
  const form = f.formOfJob(order, welder, (typed) => (typed === 'UAE' ? 'United Arab Emirates' : typed))
  assert.deepEqual(form, {
    companyId: 'co1', title: 'Welder (6G)', skills: ['TIG', 'MIG'], minExperience: '3', description: 'Pipe welding',
    ageRequirement: '21–45 years', genderRequirement: '', educationRequirement: '', openings: '3', country: 'United Arab Emirates', city: 'Dubai',
    salary: '1200.5', currency: 'AED', deadline: '2026-12-31', benefits: 'Food, Visa', contractPeriod: '2 years', interviewDate: '2026-12-20', status: 'open',
  })
  form.skills.push('Rigging')
  assert.deepEqual(welder.requiredSkills, ['TIG', 'MIG'], 'editing the draft never changes the saved title')
  const bare = f.formOfJob({ ...order, country: null, city: null, salary: null, benefits: [], contractPeriod: null, interviewDate: undefined, deadline: null, ageRequirement: undefined }, null)
  assert.deepEqual([bare.title, bare.country, bare.city, bare.salary, bare.benefits, bare.contractPeriod, bare.interviewDate, bare.deadline, bare.ageRequirement], ['', '', '', '', '', '', '', '', ''])
  assert.deepEqual([bare.skills, bare.minExperience, bare.description], [[], '0', ''])
  assert.equal(f.formOfJob({ ...order, salary: 0 }, welder).salary, '0')
})

test('a draft is unchanged when it says what is saved: spaces around a value and repeated skills do not count', () => {
  const saved = f.formOfJob(order, welder)
  assert.equal(f.sameJobForm(saved, { ...saved }), true)
  assert.equal(f.sameJobForm(saved, { ...saved, city: '  Dubai ', skills: [' TIG', 'tig', 'MIG '] }), true)
  assert.equal(f.sameJobForm(saved, { ...saved, city: 'Abu Dhabi' }), false)
  assert.equal(f.sameJobForm(saved, { ...saved, skills: ['MIG', 'TIG'] }), false, 'the order of the skills is what is saved')
  assert.equal(f.sameJobForm(saved, { ...saved, skills: ['TIG'] }), false)
  assert.equal(f.sameJobForm(saved, { ...saved, status: 'on_hold' }), false)
  assert.equal(f.sameJobForm(saved, { ...saved, educationRequirement: 'Diploma' }), false)
})

test('Filled needs every opening deployed and Closed needs no active candidate; Open and On hold are always allowed', () => {
  assert.equal(f.statusBlocked('filled', { deployed: 2, active: 0 }, '3'), true)
  assert.equal(f.statusBlocked('filled', { deployed: 3, active: 0 }, '3'), false)
  assert.equal(f.statusBlocked('closed', { deployed: 0, active: 1 }, '3'), true)
  assert.equal(f.statusBlocked('closed', { deployed: 3, active: 0 }, '3'), false)
  assert.equal(f.statusBlocked('open', { deployed: 0, active: 5 }, '3'), false)
  assert.equal(f.statusBlocked('on_hold', { deployed: 0, active: 5 }, '3'), false)
})

test('changing the job title: another saved title shows its requirements, a new title starts empty, typing on keeps what is there', () => {
  const start = f.formOfJob(order, welder)
  const typed = f.withTitle({ ...start, skills: ['TIG', 'MIG', 'Rigging'] }, 'Welder (6G) ', designations, undefined, 'd1')
  assert.deepEqual([typed.shown, typed.form.title, typed.form.skills], ['d1', 'Welder (6G) ', ['TIG', 'MIG', 'Rigging']], 'still the same title: the edits stay')
  const other = f.withTitle(start, 'cook', designations, undefined, 'd1')
  assert.deepEqual([other.shown, other.form.title, other.form.skills, other.form.minExperience, other.form.description], ['d2', 'cook', ['Baking'], '1', 'Hotel kitchen'])
  assert.equal(other.form.city, 'Dubai', 'the job\'s own terms never change with the title')
  const fresh = f.withTitle(other.form, 'Pipe fitter', designations, undefined, other.shown)
  assert.deepEqual([fresh.shown, fresh.form.skills, fresh.form.minExperience, fresh.form.description], ['', [], '0', ''])
  const more = f.withTitle({ ...fresh.form, skills: ['Threading'] }, 'Pipe fitter 2', designations, undefined, fresh.shown)
  assert.deepEqual(more.form.skills, ['Threading'], 'typing on in a new title keeps what was typed')
  const back = f.withTitle(more.form, 'WELDER (6g)', designations, undefined, more.shown)
  assert.deepEqual([back.shown, back.form.skills], ['d1', ['TIG', 'MIG']])
})

test('the shared requirements say which jobs they belong to', () => {
  assert.equal(f.sharedTitleNote('  Welder   (6G) ', 1), 'Shared by every client\'s “Welder (6G)” job.')
  assert.equal(f.sharedTitleNote('Cook', 3), 'Shared by every client\'s “Cook” job (3 jobs). A change here applies to all of them.')
  assert.equal(f.sharedTitleNote(' ', 1), 'Shared by every job with this title.')
  assert.equal(f.sharedTitleShort(1), 'Shared by every job with this title')
  assert.equal(f.sharedTitleShort(3), 'Shared by the 3 jobs with this title')
})

test('the Client shows and is picked on the Requirements tab as well as the Job tab, from one definition and one value', async () => {
  const panel = await readFile(new URL('../src/features/jobs/components/job-details-panel.tsx', import.meta.url), 'utf8')
  assert.equal((panel.match(/const clientField = \(/g) ?? []).length, 1, 'one definition of the client field')
  const requirements = panel.slice(panel.indexOf("pane('requirements', 'Requirements'"))
  assert.match(requirements.slice(0, requirements.indexOf('</FormSection>')), /\{clientField\}/, 'the Requirements tab (and the New job popup\'s requirements card) shows the client first')
  const job = panel.slice(panel.indexOf("pane('job', 'Job'"), panel.indexOf("pane('skills', 'Skills'"))
  assert.match(job, /\{clientField\}/, 'the Job tab still shows the client')
  assert.equal((panel.match(/onChange=\{\(option\) => set\('companyId', option\.companyId\)\}/g) ?? []).length, 1, 'both places edit the same form value')
})

test('create mode starts from the title chosen in New job: a saved title brings its requirements, a new one starts empty, no client yet', () => {
  const saved = f.withTitle(f.emptyJobForm('', 'INR'), 'welder (6G)', designations, undefined, '')
  assert.deepEqual([saved.shown, saved.form.companyId, saved.form.skills, saved.form.minExperience, saved.form.openings, saved.form.currency, saved.form.status],
    ['d1', '', ['TIG', 'MIG'], '3', '1', 'INR', 'open'])
  const added = f.withTitle(f.emptyJobForm('', 'INR'), 'Pipe fitter', designations, undefined, '')
  assert.deepEqual([added.shown, added.form.title, added.form.skills, added.form.description], ['', 'Pipe fitter', [], ''])
  assert.equal(f.validateJob(saved.form).companyId, 'Choose the client this job is for.', 'a job cannot exist without its client')
  assert.deepEqual(f.validateJob({ ...saved.form, companyId: 'co1' }), {})
})
