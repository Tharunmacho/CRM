import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

const read = relative => readFile(new URL(relative, import.meta.url), 'utf8')
const asModule = source => {
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
}
const m = await import(asModule(await read('../src/features/staff/merge-user-model.ts')))

const preview = {
  source: { id: 's', name: 'Sudhagar', role: 'staff', email: 's@x.in' },
  target: { id: 't', name: 'MD', role: 'manager', email: 'md@x.in' },
  moves: [
    { table: 'crm_candidates', column: 'owner_id', rows: 30 },
    { table: 'workflow_tasks', column: 'owner_id', rows: 8 },
    { table: 'workflow_tasks', column: 'created_by', rows: 4 },
    { table: 'workflow_task_remarks', column: 'author_id', rows: 0 },
    { table: 'staff_attendance_sessions', column: 'user_id', rows: 5 },
    { table: 'staff_attendance_days', column: 'user_id', rows: 1 },
    { table: 'job_requirements', column: 'created_by', rows: 2 },
  ],
  dropped: [{ table: 'staff_attendance_day_settings', rows: 3, reason: 'The MD already has a setting for these days.' }, { table: 'todo_sheet_rows', rows: 0, reason: '' }],
  totalRows: 50,
}

test('table names read as words; an unknown table is tidied', () => {
  const words = Object.fromEntries(['crm_candidates', 'workflow_tasks', 'workflow_task_remarks', 'todo_sheet_rows', 'custom_report_rows', 'custom_reports',
    'staff_attendance_sessions', 'staff_attendance_day_settings', 'crm_applications', 'crm_application_stages', 'job_requirements', 'crm_client_contacts']
    .map(table => [table, m.mergeTableLabel(table)]))
  assert.deepEqual(words, {
    crm_candidates: 'Candidates', workflow_tasks: 'Tasks', workflow_task_remarks: 'Remarks', todo_sheet_rows: 'To Do lines',
    custom_report_rows: 'Custom report', custom_reports: 'Custom report', staff_attendance_sessions: 'Attendance', staff_attendance_day_settings: 'Attendance',
    crm_applications: 'Placements', crm_application_stages: 'Stages', job_requirements: 'Job requirements', crm_client_contacts: 'Client contacts',
  })
})

test('the preview: one line per kind of record, zero rows hidden, largest first; duplicates kept with their reason', () => {
  assert.deepEqual(m.mergeLines(preview.moves).map(line => [line.label, line.rows]), [['Candidates', 30], ['Tasks', 12], ['Attendance', 6], ['Job requirements', 2]])
  assert.deepEqual(m.mergeDroppedLines(preview.dropped).map(line => [line.label, line.rows, line.reason]), [['Attendance', 3, 'The MD already has a setting for these days.']])
  assert.equal(m.mergeHeadline(preview), 'Move 50 records from Sudhagar to MD')
  assert.equal(m.mergeSuccessText({ ...preview, done: true }), 'Sudhagar merged into MD: 50 records moved')
  assert.equal(m.mergeTotal({ moves: [{ table: 'x', column: 'y', rows: 1 }] }), 1)
  assert.equal(m.recordsWord(1), '1 record')
  assert.deepEqual(m.mergeLines(null), [])
})

test('the address, the typed confirmation, who may merge and into whom', () => {
  assert.equal(m.mergePath('a b', 't', true), '/users/a%20b/merge-into/t?dryRun=true')
  assert.equal(m.mergePath('s', 't', false), '/users/s/merge-into/t?dryRun=false')
  assert.equal(m.mergeConfirmed(' sudhagar ', 'Sudhagar'), true)
  assert.equal(m.mergeConfirmed('Sudhaga', 'Sudhagar'), false)
  assert.equal(m.mergeConfirmed('', ''), false)
  const adminLevel = role => role === 'manager' || role === 'admin'
  const me = { id: 'me', role: 'admin' }
  assert.equal(m.canMergeUser(me, { id: 's', role: 'staff', active: true }, adminLevel), true)
  assert.equal(m.canMergeUser(me, { id: 'me', role: 'admin', active: true }, adminLevel), false, 'never your own account')
  assert.equal(m.canMergeUser(me, { id: 's', role: 'staff', active: true, deleted: true }, adminLevel), false, 'never a deleted account')
  assert.equal(m.canMergeUser({ id: 'r', role: 'staff' }, { id: 's', role: 'staff', active: true }, adminLevel), false, 'never a recruiter')
  const users = [{ id: 's', active: true, role: 'staff' }, { id: 't', active: true, role: 'manager' }, { id: 'off', active: false, role: 'staff' }, { id: 'gone', active: true, deleted: true, role: 'staff' }]
  assert.deepEqual(m.mergeTargets(users, 's').map(user => user.id), ['t'])
})

test('the Users screen offers "Merge into…" and the dialog previews with a dry run, confirms by name and refreshes the list', async () => {
  const page = await read('../src/screens/users/users.tsx')
  assert.match(page, /canMergeUser\(store\.me, u, isAdminLevel\) \? \[\{ label: 'Merge into…'/)
  assert.match(page, /<MergeUserDialog key=\{merging\.id\}/)
  assert.match(page, /onMerged=\{async \(message, userId\) => \{[^}]*setMerging\(null\); await refreshSaved\(message\)/)
  const dialog = await read('../src/screens/users/merge-user-dialog.tsx')
  assert.match(dialog, /api\.post<MergeResult>\(mergePath\(user\.id, targetId, true\)\)/)
  assert.match(dialog, /api\.post<MergeResult>\(mergePath\(user\.id, target\.id, false\)\)/)
  assert.match(dialog, /\{person\.name\} · \{roleLabel\(person\.role\)\}/)
  assert.match(dialog, /mergeConfirmed\(typed, user\.name\)/)
  assert.match(dialog, /variant="danger"/)
  assert.match(dialog, /`Merge and remove \$\{user\.name\}`/)
  assert.match(dialog, /failureText\(err\)/)
  assert.match(dialog, /className="form-stack uv-delete uv-merge"/) // the phone layout of the delete dialog: full-width stacked buttons, 44 px targets
  const css = await read('../src/styles/users-v2.css')
  const block = css.slice(css.indexOf('.uv-merge-scroll'), css.indexOf('/* ---------- phones and tablets'))
  assert.ok(block.length > 0)
  assert.doesNotMatch(block, /#[0-9a-f]{3,6}\b/i, 'theme tokens only, so light and dark both work')
})
