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
  assert.match(page, /downloadApiFile\('\/orders\/export', excelFileName\(`Jobs \$\{heading\}`\), undefined, matched\.map\(row => row\.order\.id\)\)/, 'Excel holds the rows on screen, in their order')
  assert.match(page, /\{adding && <NewJobDialog designationId=\{savedTitle\?\.id\} onClose=\{\(\) => setAdding\(false\)\} \/>\}/)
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
  assert.match(dialogs, /export function NewJobDialog\(\{ companyId, designationId, onClose \}: \{ companyId\?: string; designationId\?: string; onClose: \(\) => void \}\)/)
  assert.match(dialogs, /return <JobDetailsPanel create=\{\{ companyId, designationId \}\} editing onDone=\{onClose\} \/>/, 'the job page\'s own fields, in create mode')
  const title = await read('features/jobs/components/job-title-dialog.tsx')
  assert.equal(title.match(/<Field label=/g).length, 1, 'the first popup has one field: the job title')
  assert.doesNotMatch(title, /api\.(post|put)|Client/, 'it saves nothing and asks for no client')
  const panel = await read('features/jobs/components/job-details-panel.tsx')
  assert.match(panel, /<JobTitleDialog key="title" value=\{form\.title\}/)
  assert.match(panel, /<Dialog key="details" open onClose=\{cancel\} width="xl" title="New job"/, 'the details are a second, separate dialog')
  assert.match(panel, /onClick=\{\(\) => setStep\('title'\)\}>Change<\/button>/, 'Change closes the details popup and brings back the title one')
  assert.doesNotMatch(panel, /'\/orders\/new\?|newJobDraft/)
  assert.doesNotMatch(await read('app/routes.tsx'), /orders\/new/)
})

test('the details popup: the New agency look, one tab per group with Requirements (the Client dropdown) first; Create job waits for a client', async () => {
  const panel = await read('features/jobs/components/job-details-panel.tsx')
  assert.match(panel, /\? <div className=\{`jd-pane jd-card is-\$\{key\}`\} role="tabpanel" aria-label=\{label\} hidden=\{tab !== key\}>\{content\}<\/div>/,
    'one card per tab in the popup, the job page keeps its own tabs')
  assert.match(panel, /\{!creating && pane\('job', 'Job'/, 'the popup has no Job tab: the title is in its header')
  assert.match(panel, /const CREATE_TABS = \[\s*\{ key: 'requirements', label: 'Requirements', fields: \['companyId',[^\]]*\] \},\s*\{ key: 'skills', label: 'Skills'[^\n]*\n\s*\{ key: 'location', label: 'Location'[^\n]*\n\s*\{ key: 'interview', label: 'Interview'/,
    'Requirements (with the client) first, then Skills, Location, Interview')
  assert.match(panel, /const \[tab, setTab\] = useState\(CREATE_TABS\[0\]\.key\)/, 'it opens on Requirements; the typed values live in the panel, so switching tabs keeps them')
  assert.match(panel, /icon=\{<span className="cs-dlg-chip"><Briefcase size=\{22\} strokeWidth=\{1\.9\} \/><\/span>\}/, 'the New agency popup\'s icon tile')
  assert.match(panel, /subtitle=\{<>\s*<b className="jd-title-name" title=\{cleanTitle\(form\.title\)\}>\{cleanTitle\(form\.title\)\}<\/b>\s*<span className=\{cn\('jd-title-tag', pick\.kind !== 'new' && 'is-saved'\)\}>\{pick\.kind === 'new' \? 'New title' : 'Saved title'\}<\/span>/,
    'the job title with its New title / Saved title tag and Change under "New job"')
  assert.match(panel, /strip=\{<Tabs className="jd-tabs jd-create-tabs" active=\{tab\} onChange=\{setTab\}\s*tabs=\{CREATE_TABS\.map\(\(item\) => \(\{ key: item\.key, label: item\.label, alert: item\.fields\.some\(\(field\) => errors\[field\]\) \|\| \(item\.key === 'requirements' && Object\.keys\(failed\)\.length > 0\) \}\)\)\} \/>\}/,
    'the job page\'s tab strip, outside the scrolling body; a tab with a field to fix shows a dot')
  assert.match(panel, /if \(fields\.title\) \{ setStep\('title'\); return \}\s*const first = CREATE_TABS\.find\(\(item\) => item\.fields\.some\(\(field\) => fields\[field\]\)\)\s*if \(!first\) return\s*setTab\(first\.key\)/,
    'Create job opens the first tab with a field to fix')
  assert.match(panel, /querySelector\('\.jd-pane:not\(\[hidden\]\) \.ui-field-error'\)/, 'and brings its message into view')
  assert.doesNotMatch(panel, /titleAside|jd-title-chip|is-one-line/, 'no title row or squeezed note left')
  const overlay = await read('shared/ui/overlay.tsx')
  assert.match(overlay, /\{strip && <div className="dialog-strip min-w-0 shrink-0">\{strip\}<\/div>\}\s*<div className=\{cn\('dialog-body/, 'the strip stays put between header and body')
  assert.match(overlay, /\{t\.alert && <><span className="ui-tab-alert" aria-hidden="true" \/><span className="sr-only"> \(needs attention\)<\/span><\/>\}/)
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
  assert.match(panel, /const to = afterCreate\(form\.title, ids, madeTitleId\.current\)/)
  assert.doesNotMatch(panel, /'\/designations/, 'the title is never saved on its own')
  const list = await read('features/jobs/components/client-checklist.tsx')
  assert.match(list, /disabled=\{state !== 'free'\}/)
  assert.match(list, /Already has this job/)
  assert.match(list, /<details ref=\{dropdown\} className="js-client-dropdown">\s*<summary/)
  assert.match(list, /if \(\(invalid \|\| hasFailures\) && dropdown\.current\) dropdown\.current\.open = true/)
  assert.match(list, /\{action\}[\s\S]*?<details[\s\S]*?<\/summary>[\s\S]*?aria-label="Search clients"/)
  assert.match(panel, /useState<'title' \| 'details'>\('title'\)/, 'a preselected title still opens the title step')
  assert.match(list, /<span className="js-opt-text" title=\{sub \? `\$\{option\.company\} · \$\{sub\}` : option\.company\}>\s*<span className="js-opt-line">\s*<b>\{option\.company\}<\/b>/,
    'one line per client, the whole text as its tooltip')
  assert.match(list, /'Tick one or more clients'/)
  const css = await read('styles/job-details.css')
  assert.match(css, /\.jd-card \{ min-width: 0; padding: 18px 20px 20px; border: 1px solid var\(--border-main\); border-radius: 14px; background: var\(--tint-1\);/, 'the agency section card: soft grey')
  assert.match(css, /\.jd-create \.jobs-simple \.js-fields :is\(\.ui-input, \.custom-select-trigger, \.date-picker-trigger, \.js-control\) \{ background-color: var\(--bg-card\); \}/, 'white boxes')
  assert.match(css, /\.jd-create \.jobs-simple \.js-fields :is\(\.ui-input, \.custom-select-trigger, \.date-picker-trigger\) \{ height: 40px; min-height: 40px; \}/, 'equal 40px boxes')
  assert.match(css, /\.jd-create \.jd-card \.ui-fs-grid \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\); gap: 16px;/, 'a two-column grid with 16px gaps')
  assert.match(css, /\.jd-create \.jd-card\.is-requirements \.ui-fs-grid > \.jd-tall \{[^}]*grid-column: 2; grid-row: 3 \/ span 2;/, 'education beside salary and currency')
  assert.match(css, /\.jd-client-field \.js-client-list \{ grid-template-columns: minmax\(0, 1fr\); max-height: calc\(5 \* 40px \+ 4 \* 4px\); overflow-x: hidden; overflow-y: auto;/,
    'about five clients, then the list scrolls down, never sideways')
  assert.match(css, /\.jd-client-field \.js-opt-line small \{ flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; \}/, 'the contact and country give way first')
  assert.match(css, /\.js-client-tools \{ display: flex; flex: 1 1 320px;[^}]*min-width: 0; \}/, 'the search never runs over the Client label')
  assert.match(css, /\.workspace-dialog:has\(\.jd-create\.is-details\) \{ max-width: min\(920px, 96vw\); \}\s*\.workspace-dialog:has\(\.jd-create\.is-details\) > \.dialog-body \{ flex: 0 1 520px; \}/,
    'a fixed size: switching tabs never moves the popup, and a short window shrinks the body, which scrolls inside')
  assert.match(css, /:root:root \.jd-create-tabs\.ui-tabs-line \.ui-tab\[aria-selected='true'\] \{ color: var\(--primary\); \}/)
  assert.doesNotMatch(css, /grid-template-areas|jd-title-chip/, 'no side-by-side cards left')
  assert.match(await read('styles/clients-simple.css'), /\.workspace-dialog:has\(\.clients-simple, \.jd-create\) \.cs-dlg-chip \{/)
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

test('when some clients\' jobs fail to save, the popup goes to the Requirements tab (where each reason is listed) and marks it', async () => {
  const panel = await readFile(new URL('../src/features/jobs/components/job-details-panel.tsx', import.meta.url), 'utf8')
  assert.match(panel, /setGeneral\(partialMessage[^\n]*\n\s*setTab\('requirements'\)/, 'a partial failure shows the requirements tab')
  assert.match(panel, /item\.key === 'requirements' && Object\.keys\(failed\)\.length > 0/, 'the tab is marked while a client has a failure')
})
