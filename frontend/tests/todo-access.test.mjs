import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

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
  assert.match(toolbar, /\{management && !priority && <label className="td-field"/)
  assert.match(toolbar, /useTeam\(enabled/)
})

test('the Excel menu offers the import and the client-format download', async () => {
  const toolbar = await read('../src/screens/todos/todo-toolbar.tsx')
  assert.match(toolbar, /Import from Excel/)
  assert.match(toolbar, />Download Excel</)
  const api = await read('../src/screens/todos/sheet-api.ts')
  assert.match(api, /\/todo-sheet\/register\/export/)
  assert.match(api, /\/todo-sheet\/import/)
})

test('Priority navigation and workbook actions are scoped to the the MD account', async () => {
  const page = await read('../src/screens/todos/todo.tsx')
  const toolbar = await read('../src/screens/todos/todo-toolbar.tsx')
  const api = await read('../src/screens/todos/sheet-api.ts')
  assert.match(page, /sectionsFor\(store\.me\.role === 'manager'\)/)
  assert.match(page, /owner = priority \? '' : person/)
  assert.match(toolbar, /sheetsPath\(date, date, who, priority\)/)
  assert.match(api, /section: priority \? 'priority' : undefined/)
  assert.match(api, /if \(priority\) form\.set\('section', 'priority'\)/)
  assert.doesNotMatch(toolbar, /\(you\)/)
})

test('both management pickers use the five named employees in the requested order; the Admin and the MD keep their slots by role', async () => {
  const asModule = source => {
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    })
    return `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
  }
  const helper = asModule(await read('../src/shared/model/staff-order.ts'))
  const roles = asModule(await read('../src/shared/model/role-labels.ts'))
  const picker = await read('../src/screens/todos/todo-picker.ts')
  const { todoPickerOptions } = await import(asModule(picker.replace('@/shared/model/staff-order', helper).replace('@/shared/model/role-labels', roles)))
  // Before the rename: the accounts are still called MD and Administrator; the duplicate recruiters Sudhagar and Gayathri stay out.
  const before = [['Sangeetha', 'staff'], ['Sudhagar', 'staff'], [' MD ', 'manager'], ['Other recruiter', 'staff'], ['Gayathri', 'staff'],
    ['srivathsala', 'staff'], ['Yuvaraj', 'staff'], ['Administrator', 'admin']].map(([name, role], id) => ({ id: String(id), name, role }))
  assert.deepEqual(todoPickerOptions(before), [
    { id: '2', name: 'MD' },
    { id: '7', name: 'Administrator' },
    { id: '6', name: 'Yuvaraj' },
    { id: '5', name: 'Srivathsala' },
    { id: '0', name: 'Sangeetha' },
  ])
  // After the merge and rename: the Admin is called Gayathri and the MD Sudhagar; both keep their own slot, ahead of the recruiters.
  const after = [['Sangeetha', 'staff'], ['Gayathri', 'admin'], ['Yuvaraj', 'staff'], ['Sudhagar', 'manager'], ['Srivathsala', 'staff'], ['Other recruiter', 'staff']]
    .map(([name, role], id) => ({ id: String(id), name, role }))
  assert.deepEqual(todoPickerOptions(after), [
    { id: '3', name: 'Sudhagar' },
    { id: '1', name: 'Gayathri' },
    { id: '2', name: 'Yuvaraj' },
    { id: '4', name: 'Srivathsala' },
    { id: '0', name: 'Sangeetha' },
  ])
  // A recruiter named like the Admin or the MD is never in the picker.
  assert.deepEqual(todoPickerOptions([{ id: 'r', name: 'Gayathri', role: 'staff' }, { id: 's', name: 'Sudhagar', role: 'staff' }]), [])
  assert.doesNotMatch(picker, /'(Gayathri|Sudhagar)'/i)
  for (const file of ['todo-toolbar.tsx', 'todo-report.tsx']) {
    assert.match(await read(`../src/screens/todos/${file}`), /todoPickerOptions\(/)
  }
})
