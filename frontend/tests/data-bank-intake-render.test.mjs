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
    export { SourceLine, dataBankColumns, bankContext, candidateSearchMarker } from './src/features/candidates/components/data-bank-columns'
    export { RowActions, JobTitleText, JOB_TITLE_COLUMN_WIDTH, bankColumnChoices } from './src/features/candidates/components/data-bank-columns'
    export { fitColumns } from './src/features/candidates/components/column-fit'
    export { DbTable, leadingWidth } from './src/features/candidates/components/db-table'
  `, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  alias: { '@': path.join(root, 'src') },
  external: ['react', 'react-dom', 'react/jsx-runtime', 'react-router-dom', 'lucide-react'],
  loader: { '.css': 'empty' }, logLevel: 'silent',
})
const compiled = { exports: {} }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports)
const { SourceLine, DbTable, candidateSearchMarker, dataBankColumns, bankContext, RowActions, JobTitleText, JOB_TITLE_COLUMN_WIDTH, fitColumns, bankColumnChoices, leadingWidth } = compiled.exports
const store = { me: { id: 'admin', role: 'admin' }, can: () => false, user: () => undefined, applicationsFor: () => [] }
const handlers = { onOpen() {}, onReassign() {}, onEdit() {} }
const candidate = { id: 'candidate', name: 'Candidate', ref: 'REF-1', phone: '', source: 'other', sourceDetail: '', status: 'new', ownerId: null }
const renderSource = change => renderToStaticMarkup(React.createElement(SourceLine, { candidate: { ...candidate, ...change } }))

test('the default inventory columns show Source instead of Stage and keep allocation fields optional', () => {
  const columns = dataBankColumns({ store, ...handlers })
  assert.deepEqual(columns.filter(column => !column.off).map(column => column.header),
    ['Candidate', 'Job title', 'Contact', 'Source', 'Agency', 'Recruiter', 'Status', 'Last client', 'Actions'])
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
  const declined = { lastPlacement: { client: 'Gulf Recruitment', job: 'Welder · Al Noor Contracting', outcome: 'Declined at 5 · Offer letter', kind: 'declined' } }
  assert.match(cell('f:lastClient', declined), />Gulf Recruitment</)
  assert.doesNotMatch(cell('f:lastClient', { lastPlacement: null }), /Gulf Recruitment/)
  assert.equal(columns.find(column => column.key === 'f:lastJob').header, 'Last job')
  assert.equal(columns.find(column => column.key === 'f:outcome').header, 'Outcome')
  assert.match(cell('f:lastJob', declined), /title="Welder · Al Noor Contracting">Welder · Al Noor Contracting</)
  assert.match(cell('f:outcome', declined), />Declined at 5 · Offer letter</)
  for (const key of ['f:lastJob', 'f:outcome']) {
    assert.equal(cell(key, { lastPlacement: null }), '<span class="db-muted" title="Never mapped to a job" aria-label="Never mapped to a job">–</span>')
  }
})

test('the row buttons stay in the last column with room for bulk selection', () => {
  const columns = dataBankColumns({ store, ...handlers })
  const actions = columns.at(-1)
  // A recruiter's four places (form, Request, Delete, menu) take 156px, plus the bulk-selection checkbox ("Set industry" is for everyone).
  const recruiter = dataBankColumns({ store: { ...store, me: { id: 'me', role: 'staff' } }, ...handlers }).at(-1)
  assert.equal(recruiter.width, 4 * 32 + 3 * 4 + 2 * 8 + 40)
  const adminWithSelection = dataBankColumns({ store: { ...store, can: permission => permission === 'reassign' }, ...handlers }).at(-1)
  assert.equal(adminWithSelection.width, 3 * 32 + 2 * 4 + 2 * 8 + 40)
  assert.equal(actions.key, 'actions')
  assert.equal(actions.align, 'center')
  assert.equal(actions.optional, undefined)
  assert.equal(actions.sortKey, undefined)
  assert.equal(actions.fixed, true)
  // The checkbox is there whatever the permissions (everyone may select rows for "Set industry").
  assert.equal(actions.width, adminWithSelection.width)
  assert.equal(columns.filter(column => column.key === 'actions').length, 1)
})

const renderRow = (me, change = {}) => renderToStaticMarkup(React.createElement(StaticRouter, null,
  React.createElement(RowActions, { candidate: { ...candidate, ...change }, store: { ...store, me }, ...handlers })))
const order = html => [...html.matchAll(/aria-label="([^"]+)"/g)].map(match => match[1])

test('row buttons: form, then Request (staff, not theirs), then delete (admin, MD, or a recruiter in the Data Bank), then the menu', () => {
  const staff = renderRow({ id: 'me', role: 'staff' }, { ownerId: 'someone-else' })
  assert.deepEqual(order(staff), ['Open application form for Candidate', 'Request Candidate from the admin', 'Delete Candidate', 'More actions for Candidate'])
  assert.match(staff, /title="Application form"/)
  assert.match(staff, /title="Ask the admin to allocate Candidate to you"/)
  assert.match(renderRow({ id: 'me', role: 'staff' }, { ownerId: null }), /Request Candidate from the admin/)
  // Their own candidate: no Request, an empty place instead, so Delete and the menu line up with the rows above and below.
  const ownRow = renderRow({ id: 'me', role: 'staff' }, { ownerId: 'me' })
  assert.deepEqual(order(ownRow), ['Open application form for Candidate', 'Delete Candidate', 'More actions for Candidate'])
  const slots = html => [...html.matchAll(/class="(db-act(?:-slot)?(?: [^"]*)?|db-menu-trigger[^"]*)"/g)].length
  assert.equal(slots(ownRow), slots(staff))
  assert.match(ownRow, /<span class="db-act-slot" aria-hidden="true"><\/span><button[^>]*aria-label="Delete Candidate"/)
  // A candidate the page knows is on an order: no Delete for a recruiter (the server refuses it too), the place stays.
  const onOrder = React.createElement(StaticRouter, null, React.createElement(RowActions, {
    candidate: { ...candidate, ownerId: 'someone-else' }, ...handlers,
    store: { ...store, me: { id: 'me', role: 'staff' }, applicationsFor: () => [{ id: 'a', status: 'active', createdAt: '2026-01-01' }] } }))
  const busy = renderToStaticMarkup(onOrder)
  assert.doesNotMatch(busy, /Delete Candidate/)
  assert.equal(slots(busy), slots(staff))
  const admin = order(renderRow({ id: 'admin', role: 'admin' }))
  assert.deepEqual(admin, ['Open application form for Candidate', 'Delete Candidate', 'More actions for Candidate'])
  assert.deepEqual(order(renderRow({ id: 'boss', role: 'manager' })), ['Open application form for Candidate', 'Delete Candidate', 'More actions for Candidate'])
})

const RESERVED = leadingWidth({ serial: true })
const pageFit = (columns, box, saved = {}) => fitColumns(columns, box, { ...bankColumnChoices(saved), source: true }, RESERVED)

const renderTitle = change => renderToStaticMarkup(React.createElement(JobTitleText, { candidate: { ...candidate, ...change } }))

test('the Job title column comes right after the name: shown by default, sorted on job_title, retained at narrow widths', () => {
  const columns = dataBankColumns({ store, ...handlers })
  const column = columns.find(item => item.key === 'jobTitle')
  assert.equal(columns.indexOf(column), columns.findIndex(item => item.key === 'candidate') + 1)
  assert.deepEqual({ header: column.header, sortKey: column.sortKey, group: column.group, align: column.align, off: column.off, width: column.width },
    { header: 'Job title', sortKey: 'job_title', group: 'Job & experience', align: 'center', off: undefined, width: JOB_TITLE_COLUMN_WIDTH })
  assert.equal(column.optional, undefined)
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
  assert.equal(shown({ country: true }, 390), true)
  // Only an untick (or a tick) of the Job title itself decides from then on.
  assert.equal(shown({ jobTitle: false }), false)
  assert.equal(shown({ jobTitle: false, country: true }), false)
  assert.deepEqual(bankColumnChoices({ jobTitle: false, country: true }), { jobTitle: false, country: true })
  assert.deepEqual(bankColumnChoices({ country: true }), { country: true, jobTitle: true })
  // No picks at all (or only the spacing and wide-table settings) is the default table, left as it is.
  assert.deepEqual(bankColumnChoices({}), {})
  assert.deepEqual(bankColumnChoices({ __compact: true, __wide: false }), { __compact: true, __wide: false })
})

test('the Data Bank keeps the job title beside the name at desktop and phone widths', () => {
  const columns = dataBankColumns({ store, ...handlers })
  for (const box of [1240, 1111, 1037, 390]) {
    const fit = pageFit(columns, box)
    assert.equal(fit.keys[fit.keys.indexOf('candidate') + 1], 'jobTitle')
    assert.equal(pageFit(columns, box, { jobTitle: false }).keys.includes('jobTitle'), false)
  }
  assert.equal(pageFit(columns, 390).fits, false)
  assert.equal(pageFit(columns, 1111).fits, true)
  assert.equal(pageFit(columns, 1240).keys.includes('agent'), true)
})

test('the Job title cell shows the saved title in text and on hover, with guidance for a missing title', () => {
  for (const source of ['experience', 'resume', 'email', 'whatsapp', 'skills', 'preferred', 'manual', undefined]) {
    const html = renderTitle({ jobTitle: ' Chef ', jobTitleSource: source })
    assert.equal(html, '<span class="dbt-title" title="Chef"><span class="dbt-main">Chef</span></span>')
  }
  const empty = renderTitle({ jobTitle: null, jobTitleSource: null })
  assert.equal(empty, '<span class="db-muted" title="Review the resume and enter the job title in the candidate edit form"><span aria-hidden="true">–</span><span class="sr-only">Review the resume and enter the job title in the candidate edit form</span></span>')
  for (const source of ['email', 'whatsapp']) {
    assert.match(renderTitle({ source, jobTitle: null }), />Review job title</)
  }
  assert.equal(renderTitle({}), empty, 'an older server without the field reads the same')
  assert.equal(renderTitle({ jobTitle: '   ', jobTitleSource: 'manual' }), empty)
})

function renderBankTable(width, choices, change, terms = [], selectable = false) {
  const all = dataBankColumns({ store: { ...store, can: permission => selectable && permission === 'reassign' }, ...handlers, mark: candidateSearchMarker(terms) })
  const fit = pageFit(all, width, choices)
  const columns = all.filter(column => fit.keys.includes(column.key))
  const row = { ...candidate, name: 'Ravi', passportNo: 'P123', ...change }
  return renderToStaticMarkup(React.createElement(StaticRouter, null, React.createElement(DbTable, {
    rows: [row], columns, rowKey: c => c.id, label: 'Candidates', variant: 'grid', fit: !fit.wide,
    overflow: !fit.fits, serialStart: 0, selectable, controlsColumn: 'actions',
  })))
}

test('the fitted table shows the searchable title once, beside the name or above the passport', () => {
  for (const width of [390, 1240]) {
    for (const separate of [true, false]) {
      for (const source of ['resume', 'manual']) {
        const html = renderBankTable(width, separate ? {} : { jobTitle: false },
          { jobTitle: 'Welder', jobTitleSource: source }, ['weld', 'ravi', 'P123'])
        assert.match(html, /<table\b/)
        assert.doesNotMatch(html, /lucide-sparkles|dbt-title-hint/)
        assert.equal(html.includes('>Job title</'), separate)
        const name = html.indexOf('>Ravi</mark>')
        const passport = html.indexOf('>P123</mark>')
        const title = html.indexOf('>Weld</mark>er')
        assert.ok(name >= 0 && passport > name)
        assert.equal(html.split('>Weld</mark>er').length - 1, 1)
        assert.ok(separate ? title > passport : title > name && title < passport)
        assert.equal(html.includes('class="sr-only">Job title: </span>'), !separate)
      }
    }
  }
  for (const source of ['email', 'whatsapp']) {
    const html = renderBankTable(390, { jobTitle: false }, { source, jobTitle: ' ' }, ['P123'])
    assert.match(html, />Review job title</)
    assert.ok(html.indexOf('>Review job title<') < html.indexOf('>P123</mark>'))
  }
  assert.doesNotMatch(renderBankTable(390, { jobTitle: false }, {}), /Review job title|Job title: /)
})

test('the identity cell identifies resume-only matches while retaining the passport', () => {
  for (const matchedIn of ['identity', 'details', 'resume', null]) {
    const html = renderBankTable(390, {}, { matchedIn }, ['P123'])
    assert.equal(html.includes('>Found in resume</small>'), matchedIn === 'resume')
    assert.match(html, />P123<\/mark>/)
  }
})

test('the phone table keeps intake provenance and referring agency distinct', () => {
  const lead = renderBankTable(390, {}, { sourceDetail: 'lead_sheet:private-record-id' })
  assert.match(lead, />Source</)
  assert.match(lead, />Lead Sheet</)
  assert.doesNotMatch(lead, />Stage<|private-record-id/)
  const referral = renderBankTable(390, { __wide: true }, { source: 'referral', sourceDetail: 'Al Noor Agency' })
  assert.match(referral, />Referral</)
  assert.match(referral, />Agency</)
  assert.match(referral, />Al Noor Agency</)
})

test('the Data Bank renders S.No first and keeps the checkbox and row actions together at the right', () => {
  for (const width of [390, 1366]) {
    const html = renderBankTable(width, {}, {}, [], true)
    assert.match(html, /<thead><tr><th class="db-th-serial">S\.No<\/th>/)
    const row = html.match(/<tbody><tr[^>]*>([\s\S]*?)<\/tr>/)[1]
    const actions = row.match(/<td class="dbt-col-actions[^"]*">([\s\S]*?)<\/td>$/)[1]
    assert.match(actions, /Select this row/)
    assert.match(actions, /Open application form for Ravi/)
    assert.match(actions, /Delete Ravi/)
    assert.match(actions, /More actions for Ravi/)
    assert.doesNotMatch(html, /db-expand|db-xrow/)
  }
})
