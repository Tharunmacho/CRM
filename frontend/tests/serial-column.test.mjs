import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import ts from 'typescript'

/**
 * S.No in every table (the owner's rule of 2026-12-09): the DataTable's own column, on by default, and the same column in every table a
 * screen draws by hand (the reports, the statements, fee collections, the drill-down list, the To Do report, the Tasks 48-hour list).
 */
const require = createRequire(import.meta.url)
const React = require('react')
const { renderToStaticMarkup } = require('react-dom/server')
globalThis.React = React
const h = React.createElement
const read = (path) => readFile(new URL(`../src/${path}`, import.meta.url), 'utf8')
const count = (text, pattern) => (text.match(pattern) ?? []).length
const serial = await (async () => {
  const raw = (await read('shared/ui/table-serial.tsx')).replace(/^import '[^']+\.css'\r?\n/gm, '')
  const out = ts.transpileModule(raw, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText
  return import(`data:text/javascript;base64,${Buffer.from(out).toString('base64')}`)
})()

test('S.No is a row\'s place in the whole list: page 2 of 25 starts at 26, and a list paged outside the table carries on', () => {
  assert.equal(serial.SERIAL_WIDTH, 56)
  assert.equal(serial.serialOf(0, 0, 25), 1)
  assert.equal(serial.serialOf(0, 1, 25), 26)
  assert.equal(serial.serialOf(4, 2, 10), 25)
  assert.equal(serial.serialOf(0, 0, 50, 100), 101) // serialStart: 100 rows came before this page
})

test('the DataTable draws S.No itself: on by default, 56px after the selection box, pinned with the identity column, on skeleton rows and in the phone layout', async () => {
  const table = await read('shared/ui/table.tsx')
  assert.match(table, /import \{ SERIAL_WIDTH, serialOf \} from '\.\/table-serial'/)
  assert.match(table, /serial = true,/)
  assert.match(table, /serialStart = 0,/)
  assert.match(table, /<span className="ui-th-inner">S\.No<\/span>/)
  assert.match(table, /const firstSerial = serialOf\(0, safePage, pageSize, serialStart\)/) // carries on across pages, server pages too
  assert.match(table, /\{firstSerial \+ rowIndex\}/)
  assert.ok(count(table, /data-label="S\.No"/g) >= 2, 'the body cell and the skeleton cell are labelled for the phone layout')
  assert.match(table, /left: selectWidth \+ \(pinSerial \? SERIAL_WIDTH : 0\)/) // a pinned identity column sits after S.No
  assert.match(table, /\(serial \? SERIAL_WIDTH : 0\)/) // the table's least width counts the column
  const css = await read('styles/data-table.css')
  assert.match(css, /\.ui-data-table :is\(th, td\)\.ui-serial-cell \{ box-sizing: border-box; width: 56px; min-width: 56px; max-width: 56px; padding-inline: 8px; text-align: center; \}/)
  assert.match(css, /tbody td\.ui-serial-cell \{[^}]*font-variant-numeric: tabular-nums/)
  assert.doesNotMatch(css, /\.ui-serial-cell[^{}]*\{[^}]*display: none/, 'S.No stays visible in the row and the loading skeleton')
  assert.doesNotMatch(table, /ui-table-stack-/)
})

test('no screen keeps an S.No column of its own in a DataTable; only an import preview (numbered by its file row) turns it off', async () => {
  const { readdir } = await import('node:fs/promises')
  const files = []
  const walk = async (dir) => {
    for (const entry of await readdir(new URL(`../src/${dir}`, import.meta.url), { withFileTypes: true })) {
      if (entry.isDirectory()) await walk(`${dir}/${entry.name}`)
      else if (/\.tsx?$/.test(entry.name)) files.push(`${dir}/${entry.name}`)
    }
  }
  await walk('screens'); await walk('features')
  const offs = []
  for (const file of files) {
    const source = await read(file)
    assert.doesNotMatch(source, /header: '(S\.? ?NO|S\.No|S No|#)'/i, `${file} has its own S.No column`)
    if (source.includes('serial={false}')) offs.push(file)
  }
  assert.deepEqual(offs, ['features/clients/components/agency-import-dialog.tsx'])
})

test('the hand-built tables share one S.No column, heading and cell; a total row keeps the column empty and unlabelled', async () => {
  assert.equal(renderToStaticMarkup(h(serial.SerialCol)), '<col class="tbl-serial-col" style="width:56px"/>')
  assert.equal(renderToStaticMarkup(h(serial.SerialHead)), '<th scope="col" class="tbl-serial">S.No</th>')
  assert.equal(renderToStaticMarkup(h(serial.SerialCell, { n: 3 })), '<td class="tbl-serial" data-label="S.No">3</td>')
  assert.equal(renderToStaticMarkup(h(serial.SerialCell)), '<td class="tbl-serial"></td>')
  assert.match(await read('shared/ui/table-serial.tsx'), /^import '@\/styles\/table-serial\.css'/m) // the look comes with the pieces, wherever they are used
  const css = await read('styles/table-serial.css')
  assert.match(css, /th\.tbl-serial \{ box-sizing: border-box; width: 56px; padding-left: 8px; padding-right: 8px; text-align: center; \}/)
  assert.match(css, /td\.tbl-serial \{[^}]*text-align: var\(--serial-align, center\);[^}]*font-variant-numeric: tabular-nums; \}/)
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,6}\b/)
})

test('every hand-built table has S.No, numbered from its own rows (pages carry on), with the empty cell in its total rows', async () => {
  // file: [headings, numbered rows, total rows]
  const tables = {
    'features/daily-report/report-task.tsx': [3, 3, 3],
    'features/daily-report/report-lists.tsx': [2, 2, 0],
    'features/daily-report/report-lead.tsx': [1, 1, 1],
    'features/daily-report/report-sections.tsx': [1, 1, 1],
    'features/daily-report/report-table.tsx': [1, 1, 1],
    'features/daily-report/report-views.tsx': [1, 1, 0],
    'features/daily-report/drilldown-drawer.tsx': [1, 1, 0],
    'features/daily-report/report-attendance.tsx': [1, 1, 0],
    'features/daily-report/attendance-grid.tsx': [2, 2, 2],
    'features/reports/client-by-client.tsx': [2, 2, 0],
    'features/reports/monthly-statement.tsx': [1, 1, 0],
    'features/reports/fee-collections.tsx': [1, 1, 0],
    'screens/todos/todo-report.tsx': [2, 2, 0],
    'features/staff-report/staff-weekly-report.tsx': [3, 3, 1],
    'features/staff-report/staff-drawer.tsx': [3, 3, 0],
    'features/daily-report/submission-panels.tsx': [2, 2, 0], // a report's figures, and the submitted-reports list
    'screens/todos/todo-import.tsx': [1, 1, 0], // the lines to add (the rows it cannot place keep their file row)
    'features/candidate-import/components/candidate-card.tsx': [1, 1, 0], // each candidate's files
    'features/leads/components/campaigns-tab.tsx': [1, 1, 0], // forms inside an expanded campaign
    'features/leads/components/upload-dialog.tsx': [1, 1, 0], // column mappings in the import preview
  }
  for (const [file, [heads, rows, totals]] of Object.entries(tables)) {
    const source = await read(file)
    assert.match(source, /from '@\/shared\/ui\/table-serial'/, file)
    assert.equal(count(source, /<SerialHead \/>/g), heads, `${file}: S.No headings`)
    assert.equal(count(source, /<SerialCell n=\{/g), rows, `${file}: numbered rows`)
    assert.equal(count(source, /<SerialCell \/>/g), totals, `${file}: total rows`)
  }
  assert.match(await read('features/daily-report/drilldown-drawer.tsx'), /<SerialCell n=\{serialOf\(index, data\.page \?\? page, size\)\} \/>/)
  assert.match(await read('features/reports/fee-collections.tsx'), /<SerialCell n=\{data\.offset \+ index \+ 1\} \/>/)
  assert.match(await read('features/daily-report/submission-panels.tsx'), /<SerialCell n=\{serialOf\(index, data\.page \?\? page, size\)\} \/>/)
  // the spans that cover the whole row grew by the new column
  assert.match(await read('features/reports/client-by-client.tsx'), /colSpan=\{widths\.length \+ 2\}/)
  assert.match(await read('features/reports/client-by-client.tsx'), /<td colSpan=\{8\}>/)
  assert.match(await read('features/reports/fee-collections.tsx'), /colSpan=\{11\} className="fee-collection-empty"/)
  assert.match(await read('features/daily-report/report-table.tsx'), /colSpan=\{cols\.length \+ 2 \+ \(tailHead \? 1 : 0\)\}/)
  // the Task report's sideways-scrolling minimum widths count S.No
  assert.match(await read('features/daily-report/report-task.tsx'), /const MATRIX_MIN = SERIAL_WIDTH \+ NAME_WIDTH/)
})

test('rules that picked a column by its position follow it to its new place after S.No', async () => {
  assert.match(await read('styles/report-attendance.css'), /\.am-board col\.am-col-who \{ width: 9rem; \}/)
  assert.match(await read('styles/report-attendance.css'), /\.am-grid th\.is-left \{ position: sticky; left: 0; z-index: 1; \}/) // only the name stays in view
  assert.match(await read('styles/monthly-statement.css'), /\.ms-table col\.ms-col-name \{ width: 9rem; \}/)
  assert.match(await read('styles/client-tracker.css'), /\.cm-table > colgroup > col\.cm-col-client \{ width: 12rem; \}/)
  assert.match(await read('styles/client-tracker.css'), /\.cm-table tbody tr\.is-stalled > :first-child \{ box-shadow/)
  assert.match(await read('styles/report-management.css'), /\.dwm-table\.is-done col:nth-child\(4\) \{ width: 4\.5rem; \}/)
  assert.match(await read('styles/report-tables.css'), /\.dwr-status > table\.dw-table col:nth-child\(n \+ 3\) \{ width: 150px !important; \}/)
  const fees = await read('styles/ops-tables.css')
  assert.doesNotMatch(fees, /\.ops-fees tr > [^{]*\{ display: none;/)
  const files = await read('styles/import-candidates.css')
  assert.match(files, /\.ic-files th:nth-child\(3\), \.ic-files td:nth-child\(3\) \{ width: 24%; \} \.ic-files th:nth-child\(4\), \.ic-files td:nth-child\(4\) \{ width: 21%; \} \.ic-files th:nth-child\(5\), \.ic-files td:nth-child\(5\) \{ width: 27%; \}/)
  assert.doesNotMatch(files, /\.ic-files th:nth-child\(2\)|:nth-child\(4\)\) \{ text-align: left/)
  const todo = await read('styles/todo-sheet.css')
  const shares = [...todo.matchAll(/\.td-fig thead th:nth-child\((\d+)\) \{ width: (\d+)%; \}/g)]
  assert.deepEqual(shares.map(m => Number(m[1])), [2, 3, 4, 5, 6, 7, 8])
  assert.equal(shares.reduce((sum, m) => sum + Number(m[2]), 0), 100)
})

test('the staff drawer numbers each Stage by stage metric and keeps its counts under the stage headings', async () => {
  async function load(file, dependencies = {}) {
    const { outputText } = ts.transpileModule(await read('features/staff-report/' + file), { fileName: file, compilerOptions: {
      module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX,
    } })
    const exports = {}
    new Function('exports', 'require', outputText)(exports, id => dependencies[id] ?? require(id))
    return exports
  }
  const { StaffDrawer } = await load('staff-drawer.tsx', {
    './staff-report-model': await load('staff-report-model.ts'),
    './staff-report-api': { staffReportPath: () => '' },
    '@/features/reports/report-api': { useReportData: () => ({}) },
    '@/shared/state/crm-store': { useStore: () => ({ me: { id: 'viewer' } }) },
    '@/shared/ui/overlay': { Sheet: ({ children }) => children },
    '@/shared/ui/table-serial': serial,
    'react-router-dom': { useNavigate: () => () => {} },
  })
  const row = {
    id: 'recruiter', name: 'Recruiter', scoreParts: [], days: [], attendance: {}, tasks: {}, goals: {}, outcomes: {},
    stages: { inStageNow: { 1: 8, 2: 6 }, movesByStage: { 1: 4 }, reached: { 1: 9, 2: 7 } },
  }
  const report = { range: { from: '2026-12-01', to: '2026-12-07' }, highlights: [], funnel: [{ label: 'Screening' }, { label: 'Forwarded' }] }
  const html = renderToStaticMarkup(h(StaffDrawer, { row, report, onClose: () => {} }))
  const table = html.match(/<table class="sw-table sw-stages">([\s\S]*?)<\/table>/)?.[1]
  assert.ok(table, 'Stage by stage table rendered')
  const rows = [...table.matchAll(/<tr>(.*?)<\/tr>/gs)].map(([, tr]) =>
    [...tr.matchAll(/<t[hd]\b[^>]*>([^<]*)<\/t[hd]>/g)].map(([, value]) => value))
  assert.deepEqual(rows, [
    ['S.No', 'Metric', '1', '2'],
    ['1', 'Waiting in stage now', '8', '6'],
    ['2', 'Moved this period', '4', ''],
    ['3', 'Ever reached', '9', '7'],
  ])
})

test('the weekly staff report gives its name column back the rules that used to meet it as the first cell', async () => {
  const css = await read('styles/staff-report.css')
  assert.match(css, /\.sw-staff td\[data-label='Recruiter'\] \.sw-chip \{ display: table; \}/)
  assert.match(css, /\.sw-candidates td\.tbl-serial \{ min-width: 0; \}/)
  assert.match(css, /\.sw-matrix thead th:nth-child\(2\) \{ position: sticky; left: 0; z-index: 2; text-align: left; \}/) // the name stays in view, S.No scrolls away
  assert.doesNotMatch(css, /\.sw-table[^{]*td\.tbl-serial \{[^}]*grid-column:/)
})

test('report tables keep S.No in its column on phones', async () => {
  const report = await read('styles/daily-report.css')
  assert.doesNotMatch(report, /td\.tbl-serial \{[^}]*(?:grid-column|display: none)/)
  for (const file of ['report-mgmt-tabs', 'monthly-statement']) {
    assert.doesNotMatch(await read('styles/' + file + '.css'), /td\.tbl-serial \{[^}]*--serial-align:/)
  }
})

test('other lists retain their serial labels on phones', async () => {
  const todo = await read('styles/todo-sheet.css')
  assert.match(todo, /\.td-table-wrap \{[^}]*overflow-x: auto;/)
  assert.doesNotMatch(todo, /\.td-(?:team-table|table) tbody td\.tbl-serial \{[^}]*--serial-align: left;/)
  assert.doesNotMatch(await read('styles/import-candidates.css'), /\.ic-files td\.tbl-serial \{[^}]*display: flex;/)
  // the submitted reports and figures retain their cell labels
  const panels = await read('features/daily-report/submission-panels.tsx')
  for (const label of ['Day', 'Name', 'Submitted', 'Note', 'Key figures', 'Now']) assert.ok(panels.includes(`data-label="${label}"`), label)
})

test('a table whose rows already carry their own running number (a file row, a page) gets no second one', async () => {
  const todo = await read('screens/todos/todo-import.tsx')
  assert.match(todo, /<table><thead><tr><th>Row<\/th><th>Sheet<\/th>/) // the rows it cannot place, named by their row in the file
  const ocr = await read('features/candidates/components/ocr-sections.tsx')
  assert.match(ocr, /<th className=\{th\}>Page<\/th>/) // one line per page of the document, numbered by the page
  assert.ok(!ocr.includes('SerialHead'))
})

test('the Tasks 48-hour list numbers its rows and keeps its expanded row across every column', async () => {
  const tasks = await read('screens/tasks/tasks.tsx')
  assert.match(tasks, /className="tk-col-serial"/)
  assert.match(tasks, /<th scope="col" className="tk-serial">S\.No<\/th>/)
  assert.match(tasks, /colSpan=\{COLUMNS\.length \+ 1\}/)
  const css = await read('styles/tasks-page.css')
  assert.match(css, /\.tk-table \.tk-col-serial \{ width: 56px; \}/)
  assert.match(css, /td\.tk-serial \{[^}]*font-variant-numeric: tabular-nums; \}/)
})
