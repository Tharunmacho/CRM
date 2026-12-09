import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom/server.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const bundle = await build({
  stdin: { contents: `
    export { SourceLine, dataBankColumns, bankContext } from './src/features/candidates/components/data-bank-columns'
    export { RowActions, JobTitleText, JOB_TITLE_COLUMN_WIDTH, bankColumnChoices } from './src/features/candidates/components/data-bank-columns'
    export { DataBankExpanded } from './src/features/candidates/components/data-bank-expanded'
    export { fitColumns } from './src/features/candidates/components/column-fit'
    export { leadingWidth } from './src/features/candidates/components/db-table'
  `, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  alias: { '@': path.join(root, 'src') },
  external: ['react', 'react-dom', 'react/jsx-runtime', 'react-router-dom', 'lucide-react'],
  loader: { '.css': 'empty' }, logLevel: 'silent',
})
const compiled = { exports: {} }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports)
const { SourceLine, dataBankColumns, bankContext, RowActions, JobTitleText, JOB_TITLE_COLUMN_WIDTH, DataBankExpanded, fitColumns, bankColumnChoices, leadingWidth } = compiled.exports
const store = { me: { id: 'admin', role: 'admin' }, can: () => false, user: () => undefined, applicationsFor: () => [] }
const handlers = { onOpen() {}, onReassign() {}, onEdit() {} }
const candidate = { id: 'candidate', name: 'Candidate', ref: 'REF-1', phone: '', source: 'other', sourceDetail: '', status: 'new', ownerId: null }
const renderSource = change => renderToStaticMarkup(React.createElement(SourceLine, { candidate: { ...candidate, ...change } }))

test('the default inventory columns show Source instead of Stage and keep allocation fields optional', () => {
  const columns = dataBankColumns({ store, ...handlers })
  assert.deepEqual(columns.filter(column => !column.off).map(column => column.header),
    ['Actions', 'Candidate', 'Job title', 'Contact', 'Source', 'Agency', 'Recruiter', 'Status'])
  const source = columns.find(column => column.key === 'source')
  assert.equal(source.optional, undefined)
  assert.equal(source.sortKey, 'source')
  for (const key of ['f:lastJob', 'f:outcome']) assert.equal(columns.find(column => column.key === key)?.off, true)
  assert.equal(columns.some(column => column.key === 'f:stage' || column.key === 'f:order'), false)
})

test('source cells show all intake channels and only human provenance for Other', () => {
  for (const [source, label] of Object.entries({ email: 'Email', whatsapp: 'WhatsApp', walk_in: 'Walk-in', referral: 'Referral', other: 'Other' })) {
    assert.match(renderSource({ source }), new RegExp(`>${label}<`))
  }
  const lead = renderSource({ sourceDetail: 'lead_sheet:private-record-id' })
  assert.match(lead, />Other</)
  assert.match(lead, />Lead Sheet</)
  assert.doesNotMatch(lead, /lead_sheet:|private-record-id/)
  assert.match(renderSource({ sourceDetail: 'Bulk import' }), />Bulk import</)
  assert.doesNotMatch(renderSource({ source: 'referral', sourceDetail: 'Al Noor Agency' }), /Al Noor Agency/)
  assert.equal(bankContext(store).sourceLabel('other', 'lead_sheet:private-record-id'), 'Other · Lead Sheet')
})

test('Last job and Outcome show the last placement and how it ended; never mapped is a dash that says so', () => {
  const columns = dataBankColumns({ store, ...handlers })
  const cell = (key, change) => renderToStaticMarkup(React.createElement(StaticRouter, null, columns.find(column => column.key === key).render({ ...candidate, ...change })))
  const declined = { lastPlacement: { job: 'Welder · Al Noor Contracting', outcome: 'Declined at 5 · Offer letter', kind: 'declined' } }
  assert.equal(columns.find(column => column.key === 'f:lastJob').header, 'Last job')
  assert.equal(columns.find(column => column.key === 'f:outcome').header, 'Outcome')
  assert.match(cell('f:lastJob', declined), /title="Welder · Al Noor Contracting">Welder · Al Noor Contracting</)
  assert.match(cell('f:outcome', declined), />Declined at 5 · Offer letter</)
  for (const key of ['f:lastJob', 'f:outcome']) {
    assert.equal(cell(key, { lastPlacement: null }), '<span class="db-muted" title="Never mapped to a job" aria-label="Never mapped to a job">–</span>')
  }
})

test('the row buttons are the FIRST column, fixed width, centred under a centred heading, never a far-right Actions column', () => {
  const columns = dataBankColumns({ store, ...handlers })
  assert.equal(columns[0].key, 'actions')
  assert.equal(columns.findIndex(column => column.key === 'actions'), 0)
  assert.equal(columns[0].align, 'center')
  assert.equal(columns[0].optional, undefined)
  assert.equal(columns[0].sortKey, undefined)
  // three 32px buttons, two 4px gaps and the cell's 8px sides; the expand arrow, the checkbox and S.No have columns of their own
  assert.equal(columns[0].width, 32 * 3 + 4 * 2 + 8 * 2)
  assert.equal(columns[0].fixed, true)
  assert.equal(columns[columns.length - 1].key === 'actions', false)
  assert.equal(columns.filter(column => column.key === 'actions').length, 1)
})

const renderRow = (me, change = {}) => renderToStaticMarkup(React.createElement(StaticRouter, null,
  React.createElement(RowActions, { candidate: { ...candidate, ...change }, store: { ...store, me }, ...handlers })))
const order = html => [...html.matchAll(/aria-label="([^"]+)"/g)].map(match => match[1])

test('row buttons: form, then Request (staff, not theirs), then delete (admin or MD), then the menu', () => {
  const staff = renderRow({ id: 'me', role: 'staff' }, { ownerId: 'someone-else' })
  assert.deepEqual(order(staff), ['Open application form for Candidate', 'Request Candidate from the admin', 'More actions for Candidate'])
  assert.match(staff, /title="Application form"/)
  assert.match(staff, /title="Ask the admin to allocate Candidate to you"/)
  assert.match(renderRow({ id: 'me', role: 'staff' }, { ownerId: null }), /Request Candidate from the admin/)
  const own = order(renderRow({ id: 'me', role: 'staff' }, { ownerId: 'me' }))
  assert.deepEqual(own, ['Open application form for Candidate', 'More actions for Candidate'])
  const admin = order(renderRow({ id: 'admin', role: 'admin' }))
  assert.deepEqual(admin, ['Open application form for Candidate', 'Delete Candidate', 'More actions for Candidate'])
  assert.deepEqual(order(renderRow({ id: 'boss', role: 'manager' })), ['Open application form for Candidate', 'Delete Candidate', 'More actions for Candidate'])
})

// The page's own call (data-bank.tsx): the saved choices through the Job title rule, with Source always kept, after the room the
// table keeps for the arrow, the tick box (people who may reassign) and S.No.
const RESERVED = leadingWidth({ serial: true, selectable: store.can('reassign'), expandable: true })
const pageFit = (columns, box, saved = {}) => fitColumns(columns, box, { ...bankColumnChoices(saved), source: true }, RESERVED)

const renderTitle = change => renderToStaticMarkup(React.createElement(JobTitleText, { candidate: { ...candidate, ...change } }))

test('the Job title column comes right after the name: shown by default, sorted on job_title, giving way only after Agency', () => {
  const columns = dataBankColumns({ store, ...handlers })
  const column = columns.find(item => item.key === 'jobTitle')
  assert.equal(columns.indexOf(column), columns.findIndex(item => item.key === 'candidate') + 1)
  assert.deepEqual({ header: column.header, sortKey: column.sortKey, group: column.group, align: column.align, off: column.off, width: column.width },
    { header: 'Job title', sortKey: 'job_title', group: 'Job & experience', align: 'center', off: undefined, width: JOB_TITLE_COLUMN_WIDTH })
  // Optional (hidden before any required column is squeezed) and ahead of every switched-off optional column.
  assert.ok(column.optional > 0)
  assert.ok(columns.filter(item => item.off).every(item => item.optional > column.optional))
  // The jobs preferred stay one tick away in the Columns menu.
  const preferred = columns.find(item => item.key === 'f:designations')
  assert.deepEqual({ header: preferred.header, off: preferred.off, sortKey: preferred.sortKey }, { header: 'Job preferred', off: true, sortKey: 'designation' })
  assert.equal(columns.filter(item => /job title/i.test(item.header)).length, 1)
})

test('a column choice saved before the Job title column existed still shows it; only unticking it hides it', () => {
  const columns = dataBankColumns({ store, ...handlers })
  const shown = (saved, box = 4000) => pageFit(columns, box, saved).keys.includes('jobTitle')
  const before = [
    {},
    { contact: false, 'f:stage': true },
    // the old Job column of an earlier table, switched off back then, does not hide the new one
    { job: false, country: true, __compact: true },
    // "Show all" clicked before the column existed: every other column picked, more than the box holds
    Object.fromEntries(columns.filter(item => item.key !== 'jobTitle').map(item => [item.key, true])),
  ]
  for (const saved of before) assert.ok(shown(saved), JSON.stringify(saved))
  // Picked columns outlast unpicked ones on a narrow box, so earlier picks count the Job title as picked (it outlasts them too).
  // A box one pixel short of the required columns + the picked Preferred country + the Job title: Agency goes first either way.
  const required = columns.filter((column) => !column.optional && !column.off).reduce((sum, column) => sum + column.width, 0)
  const country = columns.find(item => item.key === 'country').width
  const tight = RESERVED + required + country + JOB_TITLE_COLUMN_WIDTH + 16 - 1
  assert.equal(shown({ country: true }, tight), true)
  assert.equal(fitColumns(columns, tight, { country: true, source: true }, RESERVED).keys.includes('jobTitle'), false, 'without the rule the earlier pick would push it out')
  // Only an untick (or a tick) of the Job title itself decides from then on.
  assert.equal(shown({ jobTitle: false }), false)
  assert.equal(shown({ jobTitle: false, country: true }), false)
  assert.deepEqual(bankColumnChoices({ jobTitle: false, country: true }), { jobTitle: false, country: true })
  assert.deepEqual(bankColumnChoices({ country: true }), { country: true, jobTitle: true })
  // No picks at all (or only the spacing and wide-table settings) is the default table, left as it is.
  assert.deepEqual(bankColumnChoices({}), {})
  assert.deepEqual(bankColumnChoices({ __compact: true, __wide: false }), { __compact: true, __wide: false })
})

test('on a narrow box Agency gives way first, then the Job title, after the room kept for S.No; the table stays a table', () => {
  const columns = dataBankColumns({ store, ...handlers })
  const agent = columns.find(item => item.key === 'agent')
  assert.ok(agent.optional > columns.find(item => item.key === 'jobTitle').optional, 'Agency is hidden before the Job title')
  assert.equal(agent.off, undefined, 'Agency is still shown by default when there is room')
  // A 1440 px screen with the menu open (a 1111 px box): the Job title stays, Agency waits in the expanded row and the Columns menu.
  const laptop = pageFit(columns, 1111)
  assert.equal(laptop.fits, true)
  assert.equal(laptop.keys.includes('jobTitle'), true)
  assert.equal(laptop.keys.includes('agent'), false)
  assert.equal(laptop.hidden, 1)
  // A 1366 px screen with the menu open (a 1037 px box): S.No takes the room the Job title had, so both wait there; still one table.
  const narrow = pageFit(columns, 1037)
  assert.deepEqual({ fits: narrow.fits, hidden: narrow.hidden, title: narrow.keys.includes('jobTitle') }, { fits: true, hidden: 2, title: false })
  const roomy = pageFit(columns, 1240)
  assert.equal(roomy.fits, true)
  assert.deepEqual(roomy.keys, ['actions', 'candidate', 'jobTitle', 'contact', 'source', 'agent', 'owner', 'status'])
  // Each comes back as soon as it fits: the arrow, tick box and S.No, the required columns' least widths, the scrollbar gutter,
  // then the Job title, then Agency.
  const least = RESERVED + columns.filter((column) => !column.optional && !column.off).reduce((sum, column) => sum + column.width, 0)
  assert.equal(pageFit(columns, least + JOB_TITLE_COLUMN_WIDTH + 16).keys.includes('jobTitle'), true)
  assert.equal(pageFit(columns, least + JOB_TITLE_COLUMN_WIDTH + 16).keys.includes('agent'), false)
  assert.equal(pageFit(columns, least + JOB_TITLE_COLUMN_WIDTH + 15).keys.includes('jobTitle'), false)
  assert.equal(pageFit(columns, least + JOB_TITLE_COLUMN_WIDTH + agent.width + 16).keys.includes('agent'), true)
})

test('the Job title cell: a worked-out title has a quiet sparkle with its source; a preferred or staff title has none; none is a dash', () => {
  const worked = renderTitle({ jobTitle: 'Welder', jobTitleSource: 'experience' })
  assert.match(worked, /<span class="dbt-title" title="Welder · Worked out from the most recent job in the work experience"><span class="dbt-main">Welder<\/span>/)
  assert.match(worked, /<svg[^>]*class="[^"]*dbt-title-hint[^"]*"[^>]*aria-hidden="true"/)
  assert.match(worked, /<span class="sr-only">Worked out from the most recent job in the work experience<\/span>/)
  for (const [source, note] of [['resume', 'Worked out from the resume'], ['email', 'Worked out from the email the resume came with'],
    ['whatsapp', 'Worked out from the WhatsApp message the resume came with'], ['skills', 'Worked out from the skills']]) {
    assert.match(renderTitle({ jobTitle: 'Cook', jobTitleSource: source }), new RegExp(`<span class="sr-only">${note}</span>`))
  }
  for (const source of ['preferred', 'manual']) {
    const html = renderTitle({ jobTitle: ' Chef ', jobTitleSource: source })
    assert.equal(html, '<span class="dbt-title" title="Chef"><span class="dbt-main">Chef</span></span>')
  }
  const empty = renderTitle({ jobTitle: null, jobTitleSource: null })
  assert.equal(empty, '<span class="db-muted" title="No job title found in the profile, resume or message"><span aria-hidden="true">–</span><span class="sr-only">No job title found in the profile, resume or message</span></span>')
  assert.equal(renderTitle({}), empty, 'an older server without the field reads the same')
  assert.equal(renderTitle({ jobTitle: '   ', jobTitleSource: 'manual' }), empty)
})

test('the expanded row shows the job title with the same cell', () => {
  const expanded = renderToStaticMarkup(React.createElement(StaticRouter, null,
    React.createElement(DataBankExpanded, { candidate: { ...candidate, jobTitle: 'Welder', jobTitleSource: 'resume', designations: ['Fitter'], languages: [], skills: [] }, store, context: bankContext(store), ...handlers })))
  assert.match(expanded, /<dt title="Job title">Job title<\/dt><dd title="Welder"><span class="dbt-title" title="Welder · Worked out from the resume">/)
  assert.match(expanded, /<dt title="Job preferred">Job preferred<\/dt><dd title="Fitter">Fitter<\/dd>/)
})
