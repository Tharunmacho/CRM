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

test('Use automatic is available for saved and newly typed manual titles', () => {
  const canUseAutomatic = title.canUseAutomaticJobTitle
  assert.equal(canUseAutomatic('Welder', 'experience', 'Welder', false), false)
  assert.equal(canUseAutomatic('Chef', 'preferred', 'Chef', false), false)
  assert.equal(canUseAutomatic('Chef', 'manual', 'Chef', false), true)
  assert.equal(canUseAutomatic('Welder', 'resume', 'Pipe fitter', false), true)
  assert.equal(canUseAutomatic('Chef', 'manual', '', false), false)
  assert.equal(canUseAutomatic('Chef', 'manual', '', true), false)
  assert.equal(canUseAutomatic('Welder', 'skills', '', false), false)
  assert.equal(canUseAutomatic(null, null, '', false), false)
  assert.equal(canUseAutomatic(null, null, 'Driver', false), true)
})

test('the type-ahead list is text only, trimmed and each title once; anything else is an empty list', () => {
  assert.deepEqual(title.jobTitleOptions({ titles: [' Chef ', 'Welder', 'chef', '', 7, null, 'Heavy  Driver'] }), ['Chef', 'Welder', 'Heavy Driver'])
  assert.deepEqual(title.jobTitleOptions({ titles: 'Chef' }), [])
  assert.deepEqual(title.jobTitleOptions(null), [])
  assert.deepEqual(title.jobTitleOptions(undefined), [])
  assert.deepEqual(title.jobTitleOptions({}), [])
})

test('the edit dialog sends jobTitle only when it changed, from its own state (never inside the form it sends whole)', async () => {
  const dialog = await read('../src/features/candidates/components/candidate-edit-dialog.tsx')
  const formState = dialog.slice(dialog.indexOf('const [form, setForm] = useState({'), dialog.indexOf('})', dialog.indexOf('const [form, setForm] = useState({')))
  assert.doesNotMatch(formState, /jobTitle|job_title/)
  // The title the dialog opened with is kept, so a live update of the candidate while it is open is not taken for a change.
  assert.match(dialog, /const \[jobTitle, setJobTitle\] = useState\(\(\) => \(\{ opened: candidate\.jobTitle \?\? '', source: candidate\.jobTitleSource \?\? null, text: candidate\.jobTitle \?\? '', automatic: false \}\)\)/)
  assert.match(dialog, /const title = jobTitleUpdate\(jobTitle\.opened, jobTitle\.text, jobTitle\.automatic\)/)
  assert.match(dialog, /\.\.\.\(title === undefined \? \{\} : \{ jobTitle: title \}\),/)
  assert.equal((dialog.match(/jobTitle: /g) ?? []).length, 1, 'jobTitle is put in the body in one place only')
  assert.match(dialog, /api\.patch\(`\/candidates\/\$\{candidate\.id\}`/)
  // The box sits next to Job preferred and starts from the saved title and source.
  assert.match(dialog, /<JobTitleField original=\{jobTitle\.opened\} source=\{jobTitle\.source\} value=\{jobTitle\.text\} useAutomatic=\{jobTitle\.automatic\}/)
  assert.match(dialog, /onChange=\{\(text, automatic\) => setJobTitle\(current => \(\{ \.\.\.current, text, automatic \}\)\)\}/)
  assert.match(dialog, /text\('designations', 'Job preferred'/)
  assert.ok(dialog.indexOf('<JobTitleField') < dialog.indexOf("text('designations', 'Job preferred'"))
})

test('the Job title box uses the shared suggestion box, the options list and the dialog field look; "Use automatic" is a real button', async () => {
  const field = await read('../src/features/candidates/components/job-title-field.tsx')
  assert.match(field, /import \{ SuggestInput \} from '@\/shared\/ui\/suggest-input'/)
  assert.match(field, /useJobTitleOptions\(\)/)
  assert.match(field, /className=\{cn\('ui-field', className\)\}/)
  assert.match(field, /<label className="ui-field-label" htmlFor=\{id\}>Job title<\/label>/)
  assert.doesNotMatch(field, /ui-field-hint|aria-describedby/)
  assert.match(field, /<button type="button" className="jt-auto" onClick=\{automatic\}>Use automatic<\/button>/)
  assert.match(field, /source === 'manual' \? onChange\('', true\) : onChange\(original \?\? '', false\)/)
  const hook = await read('../src/features/candidates/use-job-title-options.ts')
  assert.match(hook, /api\.get<unknown>\('\/candidates\/job-title-options'/)
  assert.match(hook, /\.catch\(\(\) => \{/)
  const css = await read('../src/styles/job-title.css')
  assert.match(css, /\.jt-auto \{[^}]*color: var\(--primary\);[^}]*\}/)
  assert.match(css, /\.jt-auto:focus-visible \{/)
  assert.match(css, /\.jt-auto \{[^}]*align-self: flex-start/)
  assert.doesNotMatch(css, /\.jt-auto \{[^}]*margin-left/)
})

test('the Data Bank sorts and filters the job title on job_title, reads saved column choices through the Job title rule, and centres the text-only title', async () => {
  const page = await read('../src/screens/candidates/data-bank.tsx')
  assert.match(page, /\['job_title:asc', 'Job title A–Z'\]/)
  assert.doesNotMatch(page, /'designation:asc'/)
  assert.match(page, /const columnChoices = useMemo\(\(\) => bankColumnChoices\(savedColumnChoices\), \[savedColumnChoices\]\)/)
  assert.match(page, /<ColumnMenu .*choices=\{columnChoices\} onChange=\{setColumnChoices\}/)
  // The same call the render tests make (pageFit in data-bank-intake-render.test.mjs).
  assert.match(page, /fitColumns\(allColumns, boxWidth, \{ \.\.\.columnChoices, source: true \}, reserved\)/)
  const filters = await read('../src/features/candidates/components/data-bank-filters.tsx')
  assert.match(filters, /\{text\('job_title', 'Contains'\)\}/)
  assert.match(filters, /const HIDDEN_KEYS = \[[^\]]*'job_title'[^\]]*\]/)
  assert.doesNotMatch(filters, /'designation'/)
  const pools = await read('../src/features/candidates/data-bank-pools.ts')
  assert.match(pools, /\{ key: 'job_title', label: 'Job title' \}/)
  const css = await read('../src/styles/job-title.css')
  assert.doesNotMatch(css, /\.dbt-title-hint/)
  assert.match(css, /\.db-tbl\.is-bank td > \.dbt-title \{ justify-content: center; \}/)
  assert.doesNotMatch(css, /#[0-9a-f]{3,6}\b/i, 'tokens only, so dark mode follows')
})
