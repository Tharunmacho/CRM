import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const read = relative => readFile(new URL(relative, import.meta.url), 'utf8')

test('recruiters can open the To Do page; the team views stay with Admin and MD', async () => {
  const store = await read('../src/shared/state/crm-store.tsx')
  assert.match(store, /todo_list: \['admin', 'manager', 'staff'\]/)
  assert.match(store, /all_reports: ADMIN_LEVEL_ROLES/)
  const routes = await read('../src/app/routes.tsx')
  assert.match(routes, /path="todo"[\s\S]{0,120}<Require capability="todo_list">/)
  const shell = await read('../src/app/layout/app-shell.tsx')
  assert.match(shell, /to: '\/todo'[^\n]*capability: 'todo_list'/)
})

test('the employee picker and the team table are shown to management only, the page asks the server for everybody else', async () => {
  for (const file of ['worksheet.tsx', 'todo-report.tsx', 'todo-register.tsx']) {
    const source = await read(`../src/screens/todos/${file}`)
    assert.match(source, /store\.can\('all_reports'\)/, file)
  }
  const sheet = await read('../src/screens/todos/worksheet.tsx')
  assert.match(sheet, /\{management && <label className="td-person"/)
  assert.match(sheet, /\{management && team\.length > 0 && <TeamOverview/)
})

test('the page offers the three views and the client-format download and import', async () => {
  const page = await read('../src/screens/todos/todo.tsx')
  for (const label of ['Daily sheet', 'Register', 'Report']) assert.ok(page.includes(`label: '${label}'`), label)
  const register = await read('../src/screens/todos/todo-register.tsx')
  assert.match(register, /Download Excel \(client format\)/)
  assert.match(register, /Import from Excel/)
  const api = await read('../src/screens/todos/sheet-api.ts')
  assert.match(api, /\/todo-sheet\/register\/export/)
  assert.match(api, /\/todo-sheet\/import/)
})
