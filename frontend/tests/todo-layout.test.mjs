import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import { test } from 'node:test'

const read = relative => readFile(new URL(relative, import.meta.url), 'utf8')

test('the landing is one card: the page title, "Daily Management Organizer", a toolbar and the six boxes, nothing else', async () => {
  const page = await read('../src/screens/todos/todo.tsx')
  assert.match(page, /<PageHeader title="To Do" \/>/)
  assert.match(page, /className="td-card"/)
  assert.match(page, /<h2>Daily Management Organizer<\/h2>/)
  for (const gone of ['td-views', 'Register', 'TodoRegister', 'SheetSummary', 'TeamOverview', 'td-legacy', 'useWorkspaceRead', 'td-totals']) assert.ok(!page.includes(gone), gone)
  const boxes = await read('../src/screens/todos/todo-boxes.tsx')
  assert.match(boxes, /SECTIONS\.map/)
  assert.match(boxes, /<Link /)
  assert.match(boxes, /tb-main/)
  assert.match(boxes, /tb-icon/)
  for (const gone of ['count', 'tally', 'pending', 'topic']) assert.ok(!boxes.includes(gone), `no ${gone} in a box`)
  const css = await read('../src/styles/todo-sheet.css')
  assert.match(css, /\.td-card \{ container: td-card \/ inline-size;/)
  const tiles = await read('../src/styles/todo-boxes.css')
  assert.match(tiles, /\.tb-grid \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/)
  assert.match(tiles, /@media \(min-width: 1200px\) \{ \.tb-grid \{ grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/)
})

test('a box opens its module at ?box=<key>; back, Esc and the six hop pills move between modules and the landing', async () => {
  const page = await read('../src/screens/todos/todo.tsx')
  assert.match(page, /useSearchParams/)
  assert.match(page, /params\.get\('box'\)/)
  assert.match(page, /event\.key !== 'Escape'/)
  assert.match(page, /document\.addEventListener\('keydown', onKey, true\)/)
  const sheet = await read('../src/screens/todos/todo-sheet-view.tsx')
  assert.match(sheet, /aria-label="Back to the six boxes"/)
  assert.match(sheet, /className="td-hop"/)
  assert.match(sheet, /<table className="td-grid"/)
  assert.match(sheet, /<th scope="col">S\.No<\/th>/)
  assert.match(sheet, /columns\.map\(column => <th scope="col" key=\{column\.id\}/)
  assert.match(sheet, /<th scope="col">Status<\/th><th scope="col">Actions<\/th>/)
  assert.match(sheet, /Add entry/)
  assert.match(sheet, /enterAction/)
})

test('a line has the toggle switch, an Edit and a Delete button named after the entry and its module, and every Edit opens the roomy editor', async () => {
  const toggle = await read('../src/screens/todos/status-toggle.tsx')
  assert.match(toggle, /<Switch compact/)
  assert.match(toggle, /mark completed/)
  assert.match(toggle, /'Pending'/)
  assert.match(toggle, /Completed/)
  const row = await read('../src/screens/todos/todo-row.tsx')
  assert.match(row, /label=\{label\('Edit'\)\}/)
  assert.match(row, /label=\{label\('Delete'\)\}/)
  assert.match(row, /`\$\{action\} entry \$\{number\} in \$\{info\.label\}`/)
  assert.match(row, /onClick=\{\(\) => setEditing\(true\)\}/)
  assert.match(row, /Delete this entry\?/)
  assert.match(row, /Yes, delete/)
  assert.match(row, /Keep it/)
  assert.match(row, /<th scope="row" className="td-no"/)
  assert.doesNotMatch(row, /line-through/)
})

test('the sheet is a real grid with a blue header, Excel row numbers and cells with 1px borders; narrow cards become labelled rows', async () => {
  const css = await read('../src/styles/todo-sheet.css')
  assert.match(css, /tbody th\.td-no \{[^}]*background: var\(--tint-2\)/)
  assert.match(css, /border-right: 1px solid var\(--td-line\); border-bottom: 1px solid var\(--td-line\)/)
  assert.match(css, /\.td-cell-input:focus \{ outline: 2px solid var\(--primary\)/)
  assert.match(css, /@container td-card \(max-width: 939px\)/)
  assert.match(css, /content: attr\(data-label\)/)
  const row = await read('../src/screens/todos/todo-row.tsx')
  for (const label of ['S.No', 'Status', 'Actions']) assert.ok(row.includes(`data-label="${label}"`), label)
  assert.match(row, /data-label=\{column\.name\}/)
})

test('the removed screens and their code are gone', async () => {
  const files = await readdir(new URL('../src/screens/todos/', import.meta.url))
  for (const gone of ['todo-register.tsx', 'use-register.ts', 'worksheet.tsx', 'sheet-section.tsx', 'sheet-summary.tsx', 'entry-row.tsx', 'todo-dialog.tsx', 'todo-meta.tsx', 'organiser.ts']) {
    assert.ok(!files.includes(gone), gone)
  }
  const styles = await readdir(new URL('../src/styles/', import.meta.url))
  assert.ok(!styles.includes('todo-v2.css'))
})

test('the management report keeps both Excel downloads, Print and the "no entries yet" marker, inside the card with a back arrow', async () => {
  const report = await read('../src/screens/todos/todo-report.tsx')
  assert.match(report, /Download Excel\s/)
  assert.match(report, /Download report \(Excel\)/)
  assert.match(report, /Print \/ save as PDF/)
  assert.match(report, /No entries yet/)
  assert.match(report, /aria-label="Back to the six boxes"/)
  assert.match(report, /byEmployee/)
  assert.match(report, /bySection/)
})

test('the columns are user-defined and shaped in ONE place: a "Customise columns" button for Admin/MD, plain headings, no per-column icons, no presets', async () => {
  const sheet = await read('../src/screens/todos/todo-sheet-view.tsx')
  assert.match(sheet, /\{management && <Button[\s\S]{0,140}className="td-customise"[\s\S]{0,120}Customise columns<\/Button>\}/)
  assert.match(sheet, /<ColumnsManager /)
  assert.match(sheet, /No columns yet/)
  for (const gone of ['EditColumnButton', 'td-coltool', 'td-colhead-tools', 'Add your first column']) assert.ok(!sheet.includes(gone), gone)
  const manager = await read('../src/screens/todos/todo-columns.tsx')
  for (const word of ['Delete this column?', 'Add option', 'Add column', 'Move column', 'SuggestInput', 'KINDS.map', 'jrf-add', 'jrf-rm', 'Save', 'Cancel']) assert.ok(manager.includes(word), word)
  const model = await read('../src/screens/todos/sheet-model.ts')
  assert.doesNotMatch(model, /activities|Client \/ Vendor|Purpose \/ Task|To Whom to Contact/)
  const hook = await read('../src/screens/todos/use-sheet.ts')
  assert.doesNotMatch(hook, /setInterval/)   // the sheet does not poll
})
