import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

const source = await readFile(new URL('../src/features/candidates/job-title.ts', import.meta.url), 'utf8')
const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
const title = await import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')

test('the helper module has no imports, so it loads on its own', () => {
  assert.doesNotMatch(source, /^\s*import\s/m)
})

test('a worked-out title says where it came from; the preferred job needs no note; staff titles only on a source line', () => {
  assert.equal(title.jobTitleNote('experience'), 'Worked out from the most recent job in the work experience')
  assert.equal(title.jobTitleNote('resume'), 'Worked out from the resume')
  assert.equal(title.jobTitleNote('email'), 'Worked out from the email the resume came with')
  assert.equal(title.jobTitleNote('whatsapp'), 'Worked out from the WhatsApp message the resume came with')
  assert.equal(title.jobTitleNote('skills'), 'Worked out from the skills')
  assert.equal(title.jobTitleNote('preferred'), '')
  assert.equal(title.jobTitleNote('preferred', 'cell'), '')
  assert.equal(title.jobTitleNote('manual'), 'Set by staff')
  assert.equal(title.jobTitleNote('manual', 'line'), 'Set by staff')
  assert.equal(title.jobTitleNote('manual', 'cell'), '')
  for (const source of ['experience', 'resume', 'email', 'whatsapp', 'skills']) assert.equal(title.jobTitleNote(source, 'cell'), title.jobTitleNote(source))
  assert.equal(title.jobTitleNote(null), '')
  assert.equal(title.jobTitleNote(undefined, 'cell'), '')
  assert.equal(title.jobTitleNote('something new'), '')
  assert.equal(title.NO_JOB_TITLE, 'No job title found in the profile, resume or message')
})

test('jobTitle is sent only when the title changed: unchanged stays out, a new title is staff\'s own, empty or "Use automatic" is null', () => {
  // Unchanged, whatever the spacing: nothing is sent, so the automatic title is never frozen as staff's own.
  assert.equal(title.jobTitleUpdate('Welder', 'Welder'), undefined)
  assert.equal(title.jobTitleUpdate('Welder', '  Welder  '), undefined)
  assert.equal(title.jobTitleUpdate('Pipe  fitter', 'Pipe fitter'), undefined)
  assert.equal(title.jobTitleUpdate(null, ''), undefined)
  assert.equal(title.jobTitleUpdate(undefined, '   '), undefined)
  // A new title, trimmed and with its spaces collapsed; a change of letter case is a change.
  assert.equal(title.jobTitleUpdate('Software Developer', '  Senior   Welder '), 'Senior Welder')
  assert.equal(title.jobTitleUpdate(null, 'Chef'), 'Chef')
  assert.equal(title.jobTitleUpdate('welder', 'Welder'), 'Welder')
  // Emptied: back to the automatic title.
  assert.equal(title.jobTitleUpdate('Chef', ''), null)
  assert.equal(title.jobTitleUpdate('Chef', '   '), null)
  // "Use automatic" wins over whatever the box holds.
  assert.equal(title.jobTitleUpdate('Chef', 'Chef', true), null)
  assert.equal(title.jobTitleUpdate('Chef', '', true), null)
  assert.equal(title.normalizeJobTitle('  head \n chef '), 'head chef')
  assert.equal(title.normalizeJobTitle(null), '')
})

test('the edit dialog note follows the box: source, staff title on save, automatic on save, nothing found', () => {
  const note = title.jobTitleFieldNote
  assert.deepEqual(note('Welder', 'experience', 'Welder', false), { note: 'Worked out from the most recent job in the work experience', offerAutomatic: false })
  assert.deepEqual(note('Chef', 'preferred', 'Chef', false), { note: '', offerAutomatic: false })
  // "Use automatic" only while the title is staff's own (saved so, or just typed).
  assert.deepEqual(note('Chef', 'manual', 'Chef', false), { note: 'Set by staff', offerAutomatic: true })
  assert.deepEqual(note('Welder', 'resume', 'Pipe fitter', false), { note: title.MANUAL_ON_SAVE, offerAutomatic: true })
  assert.deepEqual(note('Chef', 'manual', '', false), { note: title.AUTOMATIC_ON_SAVE, offerAutomatic: false })
  assert.deepEqual(note('Chef', 'manual', '', true), { note: title.AUTOMATIC_ON_SAVE, offerAutomatic: false })
  assert.deepEqual(note('Welder', 'skills', '', false), { note: title.AUTOMATIC_ON_SAVE, offerAutomatic: false })
  assert.deepEqual(note(null, null, '', false), { note: title.NO_JOB_TITLE, offerAutomatic: false })
  assert.deepEqual(note(null, null, 'Driver', false), { note: title.MANUAL_ON_SAVE, offerAutomatic: true })
})

test('the type-ahead list is text only, trimmed and each title once; anything else is an empty list', () => {
  assert.deepEqual(title.jobTitleOptions({ titles: [' Chef ', 'Welder', 'chef', '', 7, null, 'Heavy  Driver'] }), ['Chef', 'Welder', 'Heavy Driver'])
  assert.deepEqual(title.jobTitleOptions({ titles: 'Chef' }), [])
  assert.deepEqual(title.jobTitleOptions(null), [])
  assert.deepEqual(title.jobTitleOptions(undefined), [])
  assert.deepEqual(title.jobTitleOptions({}), [])
})

test('the Data Bank sorts and filters the job title on job_title, reads saved column choices through the Job title rule, and keeps the sparkle quiet', async () => {
  const page = await read('../src/screens/candidates/data-bank.tsx')
  assert.match(page, /\['job_title:asc', 'Job title A–Z'\]/)
  assert.doesNotMatch(page, /'designation:asc'/)
  assert.match(page, /const columnChoices = useMemo\(\(\) => bankColumnChoices\(savedColumnChoices\), \[savedColumnChoices\]\)/)
  assert.match(page, /<ColumnMenu .*choices=\{columnChoices\} onChange=\{setColumnChoices\}/)
  // The same call the render tests make (pageFit in data-bank-intake-render.test.mjs).
  assert.match(page, /fitColumns\(allColumns, boxWidth, \{ \.\.\.columnChoices, source: true \}\)/)
  const filters = await read('../src/features/candidates/components/data-bank-filters.tsx')
  assert.match(filters, /\{text\('job_title', 'Contains'\)\}/)
  assert.match(filters, /const HIDDEN_KEYS = \[[^\]]*'job_title'[^\]]*\]/)
  assert.doesNotMatch(filters, /'designation'/)
  const pools = await read('../src/features/candidates/data-bank-pools.ts')
  assert.match(pools, /\{ key: 'job_title', label: 'Job title' \}/)
  const css = await read('../src/styles/job-title.css')
  assert.match(css, /\.dbt-title-hint \{[^}]*width: 12px; height: 12px;[^}]*color: var\(--text-light\);[^}]*\}/)
  assert.match(css, /\.db-tbl\.is-bank td > \.dbt-title \{ justify-content: center; \}/)
  assert.doesNotMatch(css, /#[0-9a-f]{3,6}\b/i, 'tokens only, so dark mode follows')
})

test('the profile shows the source line under the job title (the Job preferred line stays), in the shared fact tiles', async () => {
  const facts = await read('../src/features/candidates/components/fact-section.tsx')
  assert.match(facts, /r\.note \? <>\{rowValue\(r\)\}<span className="cp-fact-note">\{r\.note\}<\/span><\/> : rowValue\(r\)/)
  const css = await read('../src/styles/job-title.css')
  assert.match(css, /\.cp-fact-note \{[^}]*color: var\(--text-muted\);[^}]*\}/)
})
