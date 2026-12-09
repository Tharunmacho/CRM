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
    export { DbTable } from './src/features/candidates/components/db-table'
    export { SourceLine, dataBankColumns, bankContext, candidateSearchMarker } from './src/features/candidates/components/data-bank-columns'
    export { DataBankCards } from './src/features/candidates/components/data-bank-cards'
    export { RowActions, JobTitleText, JOB_TITLE_COLUMN_WIDTH, bankColumnChoices } from './src/features/candidates/components/data-bank-columns'
    export { DataBankExpanded } from './src/features/candidates/components/data-bank-expanded'
    export { fitColumns } from './src/features/candidates/components/column-fit'
  `, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  alias: { '@': path.join(root, 'src') },
  external: ['react', 'react-dom', 'react/jsx-runtime', 'react-router-dom', 'lucide-react'],
  loader: { '.css': 'empty' }, logLevel: 'silent',
})
const compiled = { exports: {} }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports)
const { SourceLine, DbTable, candidateSearchMarker, dataBankColumns, bankContext, DataBankCards, RowActions, JobTitleText, JOB_TITLE_COLUMN_WIDTH, DataBankExpanded, fitColumns, bankColumnChoices } = compiled.exports
const store = { me: { id: 'admin', role: 'admin' }, can: () => false, user: () => undefined, applicationsFor: () => [] }
const handlers = { onOpen() {}, onReassign() {}, onEdit() {}, onOpenStage() {} }
const candidate = { id: 'candidate', name: 'Candidate', ref: 'REF-1', phone: '', source: 'other', sourceDetail: '', status: 'new', ownerId: null }
const renderSource = change => renderToStaticMarkup(React.createElement(SourceLine, { candidate: { ...candidate, ...change } }))

test('the default inventory columns show Source instead of Stage and keep allocation fields optional', () => {
  const columns = dataBankColumns({ store, ...handlers })
  assert.deepEqual(columns.filter(column => !column.off).map(column => column.header),
    ['Actions', 'Candidate', 'Job title', 'Contact', 'Source', 'Agency', 'Recruiter', 'Status'])
  const source = columns.find(column => column.key === 'source')
  assert.equal(source.optional, undefined)
  assert.equal(source.sortKey, 'source')
  for (const key of ['f:stage', 'f:order']) assert.equal(columns.find(column => column.key === key)?.off, true)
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

test('mobile cards show Source instead of Stage and keep the referring agency separate', () => {
  const renderCard = change => renderToStaticMarkup(React.createElement(StaticRouter, null,
    React.createElement(DataBankCards, { rows: [{ ...candidate, ...change }], store, ...handlers })))
  const lead = renderCard({ sourceDetail: 'lead_sheet:private-record-id' })
  assert.match(lead, /<dt>Source<\/dt>/)
  assert.match(lead, />Lead Sheet</)
  assert.doesNotMatch(lead, /<dt>Stage<\/dt>|<dt>Agency<\/dt>|private-record-id/)
  const referral = renderCard({ source: 'referral', sourceDetail: 'Al Noor Agency' })
  assert.match(referral, /<dt>Source<\/dt>/)
  assert.match(referral, />Referral</)
  assert.match(referral, /<dt>Agency<\/dt>/)
  assert.match(referral, />Al Noor Agency</)
})

test('the row buttons are the FIRST column, fixed width, centred under a centred heading, never a far-right Actions column', () => {
  const columns = dataBankColumns({ store, ...handlers })
  assert.equal(columns[0].key, 'actions')
  assert.equal(columns.findIndex(column => column.key === 'actions'), 0)
  assert.equal(columns[0].align, 'center')
  assert.equal(columns[0].optional, undefined)
  assert.equal(columns[0].sortKey, undefined)
  assert.ok(columns[0].width >= 32 * 3 + 4 * 2 + 20 + 18 + 16 + 32, 'room for three buttons beside the expand arrow and the checkbox')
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

test('cards keep their own labelled button row with Request next to Application form', () => {
  const render = (me, change) => renderToStaticMarkup(React.createElement(StaticRouter, null,
    React.createElement(DataBankCards, { rows: [{ ...candidate, ...change }], store: { ...store, me }, ...handlers })))
  const staff = render({ id: 'me', role: 'staff' }, { ownerId: null })
  assert.match(staff, /Application form<\/span><\/button><button[^>]*is-request is-label[^>]*>.*?<span>Request<\/span>/)
  assert.doesNotMatch(render({ id: 'me', role: 'staff' }, { ownerId: 'me' }), /is-request/)
  assert.doesNotMatch(render({ id: 'admin', role: 'admin' }, { ownerId: null }), /is-request/)
})

// The page's own call (data-bank.tsx): the saved choices through the Job title rule, with Source always kept.
const pageFit = (columns, box, saved = {}) => fitColumns(columns, box, { ...bankColumnChoices(saved), source: true })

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
  const tight = required + country + JOB_TITLE_COLUMN_WIDTH + 16 - 1
  assert.equal(shown({ country: true }, tight), true)
  assert.equal(fitColumns(columns, tight, { country: true, source: true }).keys.includes('jobTitle'), false, 'without the rule the earlier pick would push it out')
  // Only an untick (or a tick) of the Job title itself decides from then on.
  assert.equal(shown({ jobTitle: false }), false)
  assert.equal(shown({ jobTitle: false, country: true }), false)
  assert.deepEqual(bankColumnChoices({ jobTitle: false, country: true }), { jobTitle: false, country: true })
  assert.deepEqual(bankColumnChoices({ country: true }), { country: true, jobTitle: true })
  // No picks at all (or only the spacing and wide-table settings) is the default table, left as it is.
  assert.deepEqual(bankColumnChoices({}), {})
  assert.deepEqual(bankColumnChoices({ __compact: true, __wide: false }), { __compact: true, __wide: false })
})

test('on a narrow box Agency gives way first, so the Job title stays on a 1366 px screen (a 1037 px box) and the table stays a table', () => {
  const columns = dataBankColumns({ store, ...handlers })
  const agent = columns.find(item => item.key === 'agent')
  assert.ok(agent.optional > columns.find(item => item.key === 'jobTitle').optional, 'Agency is hidden before the Job title')
  assert.equal(agent.off, undefined, 'Agency is still shown by default when there is room')
  const narrow = pageFit(columns, 1037)
  assert.equal(narrow.fits, true)
  assert.equal(narrow.keys.includes('jobTitle'), true)
  assert.equal(narrow.keys.includes('agent'), false)
  assert.equal(narrow.hidden, 1)
  const roomy = pageFit(columns, 1240)
  assert.equal(roomy.fits, true)
  assert.deepEqual(roomy.keys, ['actions', 'candidate', 'jobTitle', 'contact', 'source', 'agent', 'owner', 'status'])
  // Each comes back as soon as it fits: the required columns' least widths, the scrollbar gutter, then the Job title, then Agency.
  const least = columns.filter((column) => !column.optional && !column.off).reduce((sum, column) => sum + column.width, 0)
  assert.equal(pageFit(columns, least + JOB_TITLE_COLUMN_WIDTH + 16).keys.includes('jobTitle'), true)
  assert.equal(pageFit(columns, least + JOB_TITLE_COLUMN_WIDTH + 16).keys.includes('agent'), false)
  assert.equal(pageFit(columns, least + JOB_TITLE_COLUMN_WIDTH + 15).keys.includes('jobTitle'), false)
  assert.equal(pageFit(columns, least + JOB_TITLE_COLUMN_WIDTH + agent.width + 16).keys.includes('agent'), true)
})

test('the Job title cell: the title is text, automatic sources remain accessible, and a missing title has a fallback', () => {
  const worked = renderTitle({ jobTitle: 'Welder', jobTitleSource: 'experience' })
  assert.match(worked, /<span class="dbt-title" title="Welder · Worked out from the most recent job in the work experience"><span class="dbt-main">Welder<\/span>/)
  assert.doesNotMatch(worked, /<svg\b/)
  assert.match(worked, /<span class="sr-only">Worked out from the most recent job in the work experience<\/span>/)
  for (const [source, note] of [['resume', 'Worked out from the resume'], ['email', 'Worked out from the email the resume came with'],
    ['whatsapp', 'Worked out from the WhatsApp message the resume came with'], ['skills', 'Worked out from the skills']]) {
    const title = renderTitle({ jobTitle: 'Cook', jobTitleSource: source })
    assert.doesNotMatch(title, /<svg\b/)
    assert.match(title, new RegExp(`<span class="sr-only">${note}</span>`))
  }
  for (const source of ['preferred', 'manual']) {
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

test('the fitted row shows the searchable title once, beside the name or above the passport', () => {
  const mark = candidateSearchMarker(['weld', 'ravi', 'P123'])
  const columns = dataBankColumns({ store, ...handlers, mark })
  const renderRow = (box, saved, change) => {
    const { keys } = pageFit(columns, box, saved)
    const visible = columns.filter(column => keys.includes(column.key))
    const row = { ...candidate, name: 'Ravi', passportNo: 'P123', ...change }
    return renderToStaticMarkup(React.createElement(StaticRouter, null,
      React.createElement(DbTable, { rows: [row], columns: visible, rowKey: c => c.id, label: 'Candidates', variant: 'grid', fit: true })))
  }
  for (const [box, choices, separate] of [[4000, {}, true], [980, { __compact: false }, false], [4000, { jobTitle: false }, false]]) {
    for (const source of ['resume', 'manual']) {
      const html = renderRow(box, choices, { jobTitle: 'Welder', jobTitleSource: source })
      assert.equal(html.includes('>Job title</'), separate)
      const name = html.indexOf('>Ravi</mark>')
      const passport = html.indexOf('>P123</mark>')
      const title = html.indexOf('>Weld</mark>er')
      assert.ok(name >= 0 && passport > name)
      assert.equal(html.split('>Weld</mark>er').length - 1, 1)
      assert.ok(separate ? title > passport : title > name && title < passport)
    }
  }
  for (const source of ['email', 'whatsapp']) {
    const html = renderRow(4000, { jobTitle: false }, { source, jobTitle: ' ' })
    assert.match(html, />Review job title</)
    assert.ok(html.indexOf('>Review job title<') < html.indexOf('>P123</mark>'))
  }
  assert.doesNotMatch(renderRow(4000, { jobTitle: false }, {}), /Review job title|Job title: /)
})

test('cards keep one title in the identity block and the expanded row retains its labelled title', () => {
  const card = renderToStaticMarkup(React.createElement(StaticRouter, null,
    React.createElement(DataBankCards, { rows: [{ ...candidate, jobTitle: 'Welder', jobTitleSource: 'resume' }], store, ...handlers })))
  assert.match(card, /class="db-mini-head"[\s\S]*?>Candidate<\/strong>[\s\S]*?class="sr-only">Job title: <\/span><span class="dbt-main">Welder<\/span>/)
  assert.equal(card.split('>Welder</span>').length - 1, 1)
  assert.doesNotMatch(card.slice(card.indexOf('class="db-mini-head"'), card.indexOf('class="db-mini-meta"')), /lucide-sparkles|dbt-title-hint/)
  assert.doesNotMatch(card, /<dt>Job title<\/dt>/)
  const expanded = renderToStaticMarkup(React.createElement(StaticRouter, null,
    React.createElement(DataBankExpanded, { candidate: { ...candidate, jobTitle: 'Welder', jobTitleSource: 'resume', designations: ['Fitter'], languages: [], skills: [] }, store, context: bankContext(store), ...handlers })))
  assert.match(expanded, /<dt title="Job title">Job title<\/dt><dd title="Welder"><span class="dbt-title" title="Welder · Worked out from the resume">/)
  const titleRow = expanded.match(/<dt title="Job title">[\s\S]*?<\/dd>/)[0]
  assert.doesNotMatch(titleRow, /<svg\b/)
  assert.match(expanded, /<dt title="Job preferred">Job preferred<\/dt><dd title="Fitter">Fitter<\/dd>/)
})
