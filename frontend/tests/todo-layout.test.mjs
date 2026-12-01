import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const read = relative => readFile(new URL(relative, import.meta.url), 'utf8')

test('the whole organizer sits in one card, with the Job requirements form grid inside it', async () => {
  const page = await read('../src/screens/todos/todo.tsx')
  assert.match(page, /className="td-card"/)
  assert.match(page, /job-requirement-form\.css/)
  const css = await read('../src/styles/todo-sheet.css')
  assert.match(css, /\.td-card \{[^}]*padding: var\(--td-pad\)/)
  assert.match(css, /--td-pad: 24px/)
  assert.match(css, /\.td-toolbar \{ position: sticky;/)
  const section = await read('../src/screens/todos/sheet-section.tsx')
  for (const name of ['jrf-section', 'jrf-band', 'jrf-band-no', 'jrf-head', 'jrf-box', 'jrf-actions', 'jrf-add']) assert.ok(section.includes(name), name)
  assert.match(section, /<span>S\.No<\/span>/)
  assert.match(section, /className="jrf-h-rm">Actions</)
  assert.match(section, /Add entry/)
})

test('a line has the toggle switch, an Edit and a Delete button named after the entry and its section', async () => {
  const toggle = await read('../src/screens/todos/status-toggle.tsx')
  assert.match(toggle, /<Switch compact/)
  assert.match(toggle, /mark completed/)
  assert.match(toggle, /'Pending'/)
  assert.match(toggle, /Completed/)
  const row = await read('../src/screens/todos/entry-row.tsx')
  assert.match(row, /label=\{label\('Edit'\)\}/)
  assert.match(row, /label=\{label\('Delete'\)\}/)
  assert.match(row, /`\$\{action\} entry \$\{number\} in \$\{where\}`/)
  assert.match(row, /Delete this entry\?/)
  assert.match(row, /Yes, delete/)
  assert.match(row, /isLongEntry/)
  assert.doesNotMatch(row, /line-through/)
})

test('the Register and the sheet draw their lines with the same row component, and the Register numbers the whole list', async () => {
  const register = await read('../src/screens/todos/todo-register.tsx')
  assert.match(register, /<EntryRow[\s\S]{0,80}number=\{index \+ 1\}/)
  assert.match(register, /<StatusFilter/)
  const sheet = await read('../src/screens/todos/sheet-section.tsx')
  assert.match(sheet, /<EntryRow[\s\S]{0,80}number=\{rowIndex \+ 1\}/)
})

test('the sheet stays crisp (no chip row, no Show filter, no caption lines) while management still sees who has written nothing', async () => {
  const sheet = await read('../src/screens/todos/worksheet.tsx')
  assert.doesNotMatch(sheet, /<EmployeeChips|<StatusFilter|td-subbar|td-sheet-sub/)
  assert.match(sheet, /<TeamOverview/)
  assert.match(sheet, /className="td-totals"/)
  const summary = await read('../src/screens/todos/sheet-summary.tsx')
  assert.match(summary, /No entries/)
  assert.match(summary, /No entries yet/)
  assert.match(summary, /Last update/)
  const report = await read('../src/screens/todos/todo-report.tsx')
  assert.match(report, /Download Excel \(client format\)/)
  assert.match(report, /Download report \(Excel\)/)
  assert.match(report, /No entries yet/)
})
