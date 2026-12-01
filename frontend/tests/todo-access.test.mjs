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

test('the employee picker, the Report button and the team list are shown to management only; staff never get another person in the address', async () => {
  for (const file of ['todo.tsx', 'todo-toolbar.tsx', 'todo-report.tsx']) {
    const source = await read(`../src/screens/todos/${file}`)
    assert.match(source, /store\.can\('all_reports'\)/, file)
  }
  const page = await read('../src/screens/todos/todo.tsx')
  assert.match(page, /const person = management \? params\.get\('person'\)/)
  assert.match(page, /const reporting = management && params\.get\('view'\) === 'report'/)
  assert.match(page, /onReport=\{management \?/)
  const toolbar = await read('../src/screens/todos/todo-toolbar.tsx')
  assert.match(toolbar, /\{management && <label className="td-person"/)
  assert.match(toolbar, /useTeam\(enabled/)
})

test('the Excel menu offers the import and the client-format download', async () => {
  const toolbar = await read('../src/screens/todos/todo-toolbar.tsx')
  assert.match(toolbar, /Import from Excel/)
  assert.match(toolbar, /Download Excel \(client format\)/)
  const api = await read('../src/screens/todos/sheet-api.ts')
  assert.match(api, /\/todo-sheet\/register\/export/)
  assert.match(api, /\/todo-sheet\/import/)
})
