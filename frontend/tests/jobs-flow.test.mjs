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

test('New job is two separate popups from one button: the title alone, then every detail; no page and no route', async () => {
  const dialogs = await read('features/jobs/components/job-dialogs.tsx')
  assert.doesNotMatch(dialogs, /OrderDialog/, 'the old all-fields dialog is gone')
  assert.match(dialogs, /export function NewJobDialog\(\{ companyId, onClose \}: \{ companyId\?: string; onClose: \(\) => void \}\)/)
  assert.match(dialogs, /return <JobDetailsPanel create=\{\{ companyId \}\} editing onDone=\{onClose\} \/>/, 'the job page\'s own fields, in create mode')
  const title = await read('features/jobs/components/job-title-dialog.tsx')
  assert.equal(title.match(/<Field label=/g).length, 1, 'the first popup has one field: the job title')
  assert.doesNotMatch(title, /api\.(post|put)|Client/, 'it saves nothing and asks for no client')
  const panel = await read('features/jobs/components/job-details-panel.tsx')
  assert.match(panel, /<JobTitleDialog key="title" value=\{form\.title\}/)
  assert.match(panel, /<Dialog key="details" open onClose=\{cancel\} width="xl" title=\{`New job · /, 'the details are a second, separate dialog')
  assert.match(panel, /onClick=\{\(\) => setStep\('title'\)\}>Change<\/button>/, 'Change closes the details popup and brings back the title one')
  assert.doesNotMatch(panel, /'\/orders\/new\?|newJobDraft/)
  assert.doesNotMatch(await read('app/routes.tsx'), /orders\/new/)
})

test('the details popup: the title on its header line, four cards side by side, the Client checklist across the top of the requirements card; Create job waits for a client', async () => {
  const panel = await read('features/jobs/components/job-details-panel.tsx')
  assert.match(panel, /\? <div className=\{`jd-pane jd-card is-\$\{key\}`\}>\{content\}<\/div>/, 'a card per group in the popup, a tab on the job page')
  assert.match(panel, /\{!creating && pane\('job', 'Job'/, 'the popup has no Job card: the title is on its header line')
  assert.match(panel, /<Dialog key="details" open onClose=\{cancel\} width="xl" title=\{`New job · \$\{cleanTitle\(form\.title\)\}`\}\s*titleAside=\{<>\s*\{pick\.kind === 'new' && <span className="jd-title-tag">New title<\/span>\}/,
    'New job · Plumber, the New title tag and Change on one header line')
  assert.doesNotMatch(panel, /jd-title-chip/, 'no title row of its own above the cards')
  assert.match(panel, /<p className="jd-note jd-full is-one-line" title=\{note\}>\{sharedTitleShort\(sharing\)\}<\/p>/, 'the shared-title note is one short line, the whole sentence on hover')
  const overlay = await read('shared/ui/overlay.tsx')
  assert.match(overlay, /titleAside\s*\n?\s*\? <div className="dialog-title-row flex min-w-0 items-center gap-3">/)
  const requirements = panel.slice(panel.indexOf("pane('requirements', 'Requirements'"))
  assert.match(requirements.slice(0, requirements.indexOf('</FormSection>')), /title="Candidate requirements and salary" className="jd-sec">\s*\{clientField\}/)
  assert.match(panel, /<ClientChecklist choices=\{choices\} selected=\{picked\}/)
  assert.match(panel, /action=\{<Button size="sm" variant="ghost" icon=\{<Plus size=\{14\} aria-hidden="true" \/>\} onClick=\{\(\) => setAddingClient\(true\)\}>New client<\/Button>\} \/>/,
    'New client sits on the checklist\'s head row, adds a client and ticks it')
  assert.match(panel, /useState<string\[\]>\(\(\) => create\?\.companyId \? \[create\.companyId\] : \[\]\)/, 'from a client\'s page that client starts ticked')
  assert.match(panel, /const waiting = creating && pending\.length === 0 && madeIds\.length === 0/)
  assert.match(panel, /disabled=\{saving \|\| waiting\} title=\{waiting \? 'Choose the client first' : undefined\}/)
  assert.match(panel, /'Choose the client to create the job\.'/, 'the footer says why Create job is off')
  assert.match(panel, /settleLimited\(pending, AT_ONCE, \(id\) => api\.post<Order>\('\/orders\/new-job', \{ \.\.\.request, order: newJobPayload\(request\.order, optionOf\.get\(id\)!, defaults\) \}\)\)/,
    'one atomic job request per ticked client, a few at a time')
  assert.match(panel, /const request = newJobRequest\(typed, available\)/, 'the title and its requirements go with each job, against what the form opened')
  assert.match(panel, /clientChoices\(options, store\.orders, titleIds, new Set\(Object\.keys\(made\)\)\)/, 'a client already made, or with a live job of this title, cannot be ticked again')
  assert.match(panel, /\{madeIds\.length === 0 && <button type="button" className="jd-title-change"/, 'once jobs exist the title stays, so a retry uses it')
  assert.match(panel, /const to = afterCreate\(form\.title, ids\)/)
  assert.doesNotMatch(panel, /'\/designations/, 'the title is never saved on its own')
  const list = await read('features/jobs/components/client-checklist.tsx')
  assert.match(list, /disabled=\{state !== 'free'\}/)
  assert.match(list, /Already has this job/)
  assert.match(list, /<div className="js-client-head">\s*\{label\}\s*\{choices\.length > 6 && <label className="cs-picker-search">[\s\S]*?<\/label>\}\s*\{action\}\s*<\/div>/,
    'Client, the search and New client on one row above the list')
  assert.match(list, /'Tick one or more clients'/)
  const css = await read('styles/job-details.css')
  assert.match(css, /@container jd-create \(min-width: 1000px\) \{\s*\.jd-create \.jd-fields \{[^}]*grid-template-areas: "skills requirements location" "interview requirements location";/,
    'side by side on a wide popup, so nothing scrolls at 1366 x 768')
  assert.match(css, /\.jd-card\.is-requirements \.ui-fs-grid > \.jd-client-field \{ grid-column: 1 \/ -1; \}/, 'the checklist spans the card, the boxes sit under it')
  assert.match(css, /\.jd-card\.is-requirements \.ui-fs-grid \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); \}/, 'the five boxes in two columns')
  assert.match(css, /\.jd-card\.is-requirements \.ui-fs-grid > \.jd-tall \{[^}]*grid-column: 2; grid-row: 3 \/ span 2;/, 'education beside salary and currency')
  assert.match(css, /\.jd-card \.jd-client-field \.js-client-list \{ max-height: calc\(3 \* 34px \+ 2 \* 4px\); \}/, 'about three clients show, then only the list scrolls')
  assert.match(css, /\.jd-card \.jd-client-field \.cs-rec \{ min-height: 34px;/, 'one line per client')
  assert.match(css, /\.jd-client-field \.js-opt-text \{ display: flex; flex-wrap: wrap; align-items: baseline;/, 'the name, then contact and country on the same line')
  assert.doesNotMatch(css, /jd-title-chip|grid-row: 1 \/ span 5/, 'no title row, no half-width checklist')
  assert.match(css, /\.workspace-dialog:has\(\.jd-create\.is-details\) \{ max-width: min\(1180px, 96vw\); \}/)
  assert.doesNotMatch(await read('styles/jobs-simple.css'), /\.js-chosen|\.js-pick-head|\.js-new-job/, 'the old dialog steps\' rules are gone')
})

test('the desktop title step reserves its suggestions row when blur closes the list', async () => {
  const css = await read('styles/jobs-simple.css')
  assert.match(css, /@media screen and \(min-width: 761px\) \{\s*#new-job-title \.js-combo \{ grid-template-rows: auto min\(208px, 30dvh\); \}\s*#new-job-title \.js-combo-list \{[^}]*max-height: 100%; \}/)
  assert.match(css, /\.jobs-simple \.js-combo-list \{[^}]*overflow-y: auto;/)
  const dialog = await read('features/jobs/components/job-title-dialog.tsx')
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
  assert.match(panel, /<div className="jd-pane" role="tabpanel" aria-label=\{label\} hidden=\{section !== key\}>/)
  assert.match(panel, /\{pane\('interview', 'Interview', /)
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

test('client detail: New job opens the dialog, and the create page has the client ticked; jobs and candidates are tables, not boxes', async () => {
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
