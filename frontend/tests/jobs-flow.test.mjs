import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('../src/', import.meta.url))
const read = (relative) => readFile(path.join(root, relative), 'utf8')

test('the Jobs list is a table only: no card view, no layout switch, the title opens the job', async () => {
  const page = await read('screens/jobs/jobs.tsx')
  assert.doesNotMatch(page, /cs-layout|JobCards|crm-jobs-layout|cs-card|LAYOUT_KEY/)
  assert.match(page, /<Link to=\{`\/orders\/\$\{row\.order\.id\}`\} className="js-title-link"/)
  assert.match(page, /const edit = \(order: Order\) => navigate\(`\/orders\/\$\{order\.id\}\?edit=1`\)/, 'Edit opens the job page ready to edit')
  assert.match(page, /downloadApiFile\('\/orders\/export', excelFileName\('Jobs'\), undefined, matched\.map\(row => row\.order\.id\)\)/, 'Excel holds the rows on screen, in their order')
  assert.match(page, /\{adding && <NewJobDialog onClose=\{\(\) => setAdding\(false\)\} \/>\}/)
  assert.match(page, /newJobIds/, 'jobs just created are lit up')
  const columns = page.slice(page.indexOf('const columns: Column<JobRow>[]'), page.indexOf('return <Panel flush'))
  assert.deepEqual([...columns.matchAll(/header: '([^']+)'/g)].map(match => match[1]),
    ['Job', 'Client', 'Location', 'Salary', 'Openings', 'Number of profiles', 'Deadline', 'Status', 'Actions'])
  assert.match(columns, /row\.profiles/)
  assert.match(columns, /dateTime=\{row.order.deadline\}/)
  assert.match(page, /stackBelow=\{false\}/)
  const css = await read('styles/jobs-simple.css')
  assert.doesNotMatch(css, /\.js-facts|\.js-chip\b|js-new-card/, 'no card rules left')
})

test('New job: step 1 is the job title only, step 2 the clients; no other field in the dialog', async () => {
  const dialogs = await read('features/jobs/components/job-dialogs.tsx')
  assert.doesNotMatch(dialogs, /OrderDialog/, 'the old all-fields dialog is gone')
  assert.match(dialogs, /export function NewJobDialog\(\{ companyId, onClose \}: \{ companyId\?: string; onClose: \(\) => void \}\)/)
  assert.match(dialogs, /<form id="new-job-title"/)
  assert.match(dialogs, /<form id="new-job-clients"/)
  for (const field of ['Salary', 'Openings', 'Deadline', 'Currency', 'Benefits', 'Interview date', 'Responsibilities']) {
    assert.doesNotMatch(dialogs, new RegExp(`label="${field}`), `${field} is filled in on the job's page`)
  }
  assert.doesNotMatch(dialogs, /api\.post<Designation>|'\/designations'/, 'the wizard never saves a title separately')
  assert.match(dialogs, /settleLimited\(pending, AT_ONCE, \(id\) => api\.post<Order>\('\/orders\/new-job', newJobBody\(/, 'one atomic job request per ticked client')
  assert.match(dialogs, /Already has this job/)
  assert.match(dialogs, /if \(step === 'clients'\) pickBox\.current\?\.querySelector<HTMLInputElement>\('input\[type="text"\], input\[type="checkbox"\]:not\(:disabled\)'\)\?\.focus\(\)/,
    'step 2 starts on the client search or the first client that can be ticked, not on the close button')
})

test('the desktop title step reserves its suggestions row when blur closes the list', async () => {
  const css = await read('styles/jobs-simple.css')
  assert.match(css, /@media screen and \(min-width: 761px\) \{\s*#new-job-title \.js-combo \{ grid-template-rows: auto min\(208px, 30dvh\); \}\s*#new-job-title \.js-combo-list \{[^}]*max-height: 100%; \}/)
  assert.match(css, /\.jobs-simple \.js-combo-list \{[^}]*overflow-y: auto;/)
  const dialog = await read('features/jobs/components/job-dialogs.tsx')
  assert.match(dialog, /type="submit" form="new-job-title">Continue<\/Button>/)
  const picker = await read('features/jobs/components/search-select.tsx')
  const combo = picker.slice(picker.indexOf('export function ComboInput('), picker.indexOf('const splitSkill'))
  assert.match(combo, /role="combobox" aria-expanded=\{visible\} aria-controls=\{visible \? listId : undefined\}/)
  assert.match(combo, /\{visible && <ul id=\{listId\} role="listbox"/)
})

test('the job page edits the job in place: ?edit=1 opens the form, and the matched candidates are a table with Excel', async () => {
  const detail = await read('screens/jobs/order-detail.tsx')
  assert.match(detail, /useState\(\(\) => params\.get\('edit'\) === '1' && store\.can\('manage_records'\)\)/)
  assert.match(detail, /<JobDetailsPanel order=\{order\}[\s\S]*?section=\{detailsSection\} onSectionChange=\{setDetailsSection\} onEdit=\{startEdit\} onDone=\{doneEditing\} \/>/)
  assert.ok(detail.indexOf('<JobDetailsPanel') < detail.indexOf('<SummaryCards'))
  assert.match(detail, /visibleApps\.length > 0 \? <ExcelButton table=\{matchedExcel\} \/>/)
  assert.equal((detail.match(/>Match candidates<\/Button>/g) ?? []).length, 1)
  assert.doesNotMatch(detail, /OrderDialog|jv-mcard|useMinWidth|jv-detail-grid/, 'no dialog and no card view')
  assert.doesNotMatch(await read('features/jobs/components/order-parts.tsx'), /export function useMinWidth/)
  const start = detail.indexOf('const matchedColumns: Column<Application>[]')
  const columns = detail.slice(start, detail.indexOf('const matchedExcel', start))
  const shares = [...columns.matchAll(/width: '(\d+)%'/g)].reduce((sum, match) => sum + Number(match[1]), 0)
  assert.equal(shares, 100)
  assert.match(columns, /key: 'actions',\s+header: 'Actions',\s+actions: true,\s+width: '16%'/)
  assert.match(detail, /stackBelow=\{false\}/)
  assert.match(detail, /onView=\{matchedView.onView\}/)
  assert.match(detail, /matchedView\.rows\(\), 'Candidates'/)
})

test('the job page form shows the job, then the four groups of requirements, and guards unsaved changes', async () => {
  const panel = await read('features/jobs/components/job-details-panel.tsx')
  const sections = [...panel.matchAll(/<FormSection .*? title="([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(sections, ['Job', 'Responsibilities and skills', 'Candidate requirements and salary', 'Location and openings', 'Interview'])
  assert.match(panel, /<Tabs tabs=\{DETAIL_TABS\} active=\{section\}/)
  assert.match(panel, /role="tabpanel" aria-label="Interview" hidden=\{section !== 'interview'\}/)
  assert.match(panel, /revealErrors\(found\)/)
  assert.doesNotMatch(await read('features/jobs/components/job-dialogs.tsx'), /Tick the clients who need this job/)
  for (const label of ['Responsibilities', 'Required / additional skills', 'Minimum experience (years)', 'Age requirement', 'Gender requirement', 'Education requirement',
    'Salary (per month)', 'Currency', 'Country', 'City', 'Openings', 'Deadline', 'Contract period', 'Benefits', 'Interview date']) {
    assert.ok(panel.includes(`label="${label}"`), label)
  }
  assert.match(panel, /validateJob\(/)
  assert.match(panel, /jobDetailsBody\(/)
  assert.match(panel, /api\.put<Order>\('\/orders\/' \+ order\.id \+ '\/job-details', payload\)/)
  assert.doesNotMatch(panel, /'\/designations/)
  assert.match(panel, /jobErrorsFromApi\(/)
  assert.match(panel, /window\.addEventListener\('beforeunload', beforeUnload\)/, 'closing or reloading the tab asks first')
  assert.match(panel, /document\.addEventListener\('click', click, true\)/, 'a link inside the app asks first')
  assert.match(panel, /'Leave without saving\?'/)
})

test('client detail: New job opens the dialog with the client ticked; jobs and candidates are tables, not boxes', async () => {
  const page = await read('screens/clients/client-detail.tsx')
  assert.match(page, /\{addingJob && <NewJobDialog companyId=\{jobFor\} onClose=\{\(\) => setAddingJob\(false\)\} \/>\}/)
  assert.match(page, /const jobFor = \(activeCompanies\.find\(\(company\) => company\.id === employer\) \?\? activeCompanies\[0\]\)\?\.id/, 'only an active company is ticked')
  assert.equal(page.match(/disabled=\{!!jobOff\} title=\{jobOff\}/g).length, 2, 'both New job buttons say why they are off')
  assert.doesNotMatch(page, /OrderDialog|cd-order-list|cd-progress|<table/)
  assert.doesNotMatch(page, /align: '(left|right)'/, 'every column is centred')
  for (const [header, field] of [['Number of profiles', 'profiles'], ['Matched', 'matched'], ['Selected', 'selected']]) {
    assert.ok(page.includes("header: '" + header + "', value: (row: JobRow) => row." + field))
    assert.ok(page.includes('render: (row) => <span className="tnum">{row.' + field + '}</span>'))
  }
  const css = await read('styles/clients.css')
  assert.doesNotMatch(css, /\.cd-cands\b|\.cd-order-|\.cd-progress|\.cd-no-candidates/, 'the job box rules are gone')
})
