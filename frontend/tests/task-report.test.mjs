import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(relative) {
  const source = await readFile(new URL(relative, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}
const read = (relative) => readFile(new URL(relative, import.meta.url), 'utf8')

const m = await load('../src/features/reports/task-report-model.ts')
const cs = await load('../src/features/reports/client-status-model.ts')
const excel = await load('../src/shared/lib/excel-table.ts')

test('Stage status: In this stage now by default; Completed / Stopped in dates need a date (a stage is optional)', () => {
  assert.deepEqual(cs.STAGE_STATUSES.map(s => [s.value, s.label]),
    [['now', 'In this stage now'], ['completed', 'Completed in dates'], ['stopped', 'Stopped in dates']])
  const base = { clientId: '', orderId: '', ownerId: '' }
  assert.equal(cs.stageNumber({ ...base, stage: '1' }), 1)
  assert.equal(cs.stageNumber({ ...base, stage: '' }), null)
  assert.equal(cs.stageNumber(base), null)
  assert.equal(cs.effectiveStageStatus({ ...base, stage: '1', from: '2026-12-01' }, 'completed'), 'completed')
  assert.equal(cs.effectiveStageStatus({ ...base, stage: '1', to: '2026-12-10' }, 'stopped'), 'stopped')
  assert.equal(cs.effectiveStageStatus({ ...base, stage: '1' }, 'completed'), 'now')   // no dates: the sheet as it always was
  assert.equal(cs.effectiveStageStatus({ ...base, from: '2026-12-01' }, 'completed'), 'completed')   // no stage: every stage
  assert.equal(cs.effectiveStageStatus({ ...base, stage: '3' }, 'now'), 'now')
})

test('Completed lists everyone who completed the stage in the dates, even if they moved on; never the stops', () => {
  const row = (over) => ({ stageNo: 1, travelled: false, ...over })
  const rows = [row({ candidateId: 'a', completedStage: 1, completion: 'completed', stageNo: 5 }),   // prescreened, now at Offer letter
    row({ candidateId: 'b', completedStage: 1, completion: 'stopped' }),                            // failed prescreening
    row({ candidateId: 'c', completedStage: 1, completion: 'completed', stageNo: 13, travelled: true }),
    row({ candidateId: 'd', completedStage: 2, completion: 'completed' })]
  assert.deepEqual(cs.completedRowsFor(rows, 1, 'completed').map(r => r.candidateId), ['a', 'c'])
  assert.deepEqual(cs.completedRowsFor(rows, 1, 'stopped').map(r => r.candidateId), ['b'])
  assert.deepEqual(cs.completedRowsFor(rows, 2, 'completed').map(r => r.candidateId), ['d'])
  // no stage chosen: every stage's completions (or stops) in the dates, one row per stage done
  assert.deepEqual(cs.completedRowsFor(rows, null, 'completed').map(r => r.candidateId), ['a', 'c', 'd'])
  assert.deepEqual(cs.completedRowsFor(rows, null, 'stopped').map(r => r.candidateId), ['b'])
  const keys = cs.completedRowsFor([...rows, row({ candidateId: 'a', completedStage: 2, completion: 'completed' })], null, 'completed').map(cs.completedRowKey)
  assert.equal(new Set(keys).size, keys.length)
})

test('the sheet adds the day, the result and who did it for Completed / Stopped, after Status', () => {
  assert.equal(cs.sheetColumnsFor('now'), cs.CLIENT_STATUS_COLUMNS)
  const keys = cs.sheetColumnsFor('completed').map(c => c.key)
  const at = keys.indexOf('status')
  assert.deepEqual(keys.slice(at, at + 5), ['status', 'completedStageLabel', 'completedOn', 'completedOutcome', 'owner'])
  assert.equal(cs.sheetColumnsFor('stopped').find(c => c.key === 'completedOn').label, 'Stopped on')
  assert.equal(cs.shortDate('2026-12-01'), '01 Dec 2026')
  assert.equal(cs.clientStatusPath({ clientId: '', orderId: '', ownerId: '', stage: '1', from: '2026-12-01' }, { stages: true }),
    '/reports/client-status?process=current&withStages=true&stage=1&from=2026-12-01')
})

test('one Excel request: the candidate sheet as on screen (S.No added), the period and the recruiter', () => {
  const body = excel.excelBody({ fileName: 'Task report 2026-12-28.xlsx', sheet: 'Candidates', columns: ['DOC', 'Candidate'], rows: [['01.12.2026', 'Asha  Test']] })
  const request = m.taskReportExportBody(body, { from: '2026-12-01', to: '', ownerId: 'u1' })
  assert.deepEqual(request, { fileName: 'Task report 2026-12-28.xlsx', columns: ['S.No', 'DOC', 'Candidate'], rows: [[1, '01.12.2026', 'Asha Test']], from: '2026-12-01', ownerId: 'u1' })
  assert.equal(m.TASK_REPORT_EXPORT_PATH, '/reports/task-report/export.xlsx')
})

test('the screen: the sheet as before plus the Stage status filter, and one Excel file from the server; the statement keeps the Work report', async () => {
  const task = await read('../src/features/reports/task-report.tsx')
  assert.match(task, /<ClientStatusReport title="Task report" taskReport \/>/)
  const screen = await read('../src/features/reports/client-status.tsx')
  assert.doesNotMatch(screen, /role="tablist"|TaskStages|useWorkByDay/)        // no sections, no Stages table
  // after the dates, shown once a date is chosen
  assert.match(screen, /aria-label="To date"[\s\S]*?<\/label>\s*\{taskReport && dated && <label className="rm-filter rm-filter-wide cs-stage-status">\s*<span>Stage status<\/span>/)
  assert.match(screen, /const dated = !!\(filters\.from \|\| filters\.to\)/)
  assert.doesNotMatch(screen, /disabled=\{option\.value !== 'now'/)   // Completed / Stopped work without a stage too
  assert.match(screen, /clientStatusPath\(filters, \{ stages: stageStatus !== 'now' \}\)/)   // the period's completions only when asked
  assert.match(screen, /stageStatus !== 'now' \? completedRowsFor\(data\?\.stages\?\.rows \?\? NO_ROWS, stageNo, stageStatus\)/)
  assert.match(screen, /downloadApiFile\(TASK_REPORT_EXPORT_PATH, body\.fileName, 90_000, taskReportExportBody\(body, period\)\)/)
  assert.match(screen, /dataTableExcel\(excelFileName\(title\), columns, view\.rows\(\), 'Candidates'\)/)
  const statement = await read('../src/features/reports/monthly-statement.tsx')
  assert.match(statement, /STATEMENT_VIEWS\.map/)
})

test('the server: the routes, their scope, the Custom report section on the first sheet, registered before /{report}/export.xlsx', async () => {
  const router = await read('../../backend/app/api/routers/task_report.py')
  assert.ok(router.includes('prefix="/api/reports/task-report"'))
  assert.ok(router.includes('@router.post("/export.xlsx")'))
  assert.ok(router.includes('Only an admin or MD can choose another recruiter.'))
  assert.ok(router.includes('heading = f"Custom report, {first'))
  assert.ok(router.includes('"No Custom report entries in this period."'))
  const main = await read('../../backend/app/main.py')
  assert.ok(main.indexOf('app.include_router(task_report_router.router)') < main.indexOf('app.include_router(reports.router)'))
})
