import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(relative) {
  const source = await readFile(new URL(relative, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}

const w = await load('../src/features/reports/daily-work-model.ts')
const read = (relative) => readFile(new URL(relative, import.meta.url), 'utf8')

const day = (over = {}) => ({ date: '2026-12-01', off: false, tasks: [], tasksMore: 0, custom: [], customMore: 0, ...over })
const task = { at: '2026-12-01T05:02:00Z', kind: 'Call', text: 'Followed up Ravi' }
const entry = { at: '2026-12-01T09:30:00Z', text: 'Sourced 12 welders', status: 'pending' }
const TODAY = '2026-12-10'

test('the worked-on rule: Tasks, Custom report or both; an off day is Off; a later day is not judged; else No work', () => {
  assert.equal(w.workedOn(day({ tasks: [task] }), TODAY), 'tasks')
  assert.equal(w.workedOn(day({ custom: [entry] }), TODAY), 'custom')
  assert.equal(w.workedOn(day({ tasks: [task], custom: [entry] }), TODAY), 'both')
  assert.equal(w.workedOn(day(), TODAY), 'none')
  assert.equal(w.workedOn(day({ off: true }), TODAY), 'off')
  assert.equal(w.workedOn(day({ date: '2026-12-11' }), TODAY), 'future')
  assert.equal(w.workedOn(day({ date: TODAY }), TODAY), 'none')            // today itself counts
  assert.equal(w.workedOn(undefined, TODAY), 'future')                      // a day the server did not list
})

test('work on an off day still shows as work, and items the server left out ("more") count as work', () => {
  assert.equal(w.workedOn(day({ off: true, custom: [entry] }), TODAY), 'custom')
  assert.equal(w.workedOn(day({ tasksMore: 3 }), TODAY), 'tasks')
  assert.equal(w.workedOn(day({ customMore: 1, tasks: [task] }), TODAY), 'both')
  assert.equal(w.workedOn(day({ tasksMore: -2 }), TODAY), 'none')
})

test('the server noWork flag decides No work: a day before attendance was recorded is not No work, a counted day is', () => {
  assert.equal(w.workedOn(day({ noWork: false }), TODAY), 'future')
  assert.equal(w.workedOn(day({ noWork: true }), TODAY), 'none')
  assert.equal(w.workedOn(day({ noWork: false, tasks: [task] }), TODAY), 'tasks')
  assert.match(w.dayTooltip(day({ noWork: false }), '2026-12-01', TODAY), /not counted/)
})

test('the words and the overview letters of each kind of day', () => {
  assert.deepEqual(w.WORKED_ON_LABEL, { tasks: 'Tasks', custom: 'Custom report', both: 'Tasks + Custom report', none: 'No work', off: 'Off', future: '—' })
  assert.deepEqual(w.WORKED_ON_LETTER, { tasks: 'T', custom: 'C', both: 'T+C', none: '–', off: 'off', future: '' })
  assert.deepEqual(w.CUSTOM_STATUS_LABEL, { pending: 'Pending', completed: 'Completed' })
})

test('a date reads as "Mon 01 Dec", and its day number heads the overview column', () => {
  assert.equal(w.dayLabel('2026-12-01'), 'Tue 01 Dec')
  assert.equal(w.dayLabel('2026-12-28'), 'Mon 28 Dec')
  assert.equal(w.dayLabel('2027-02-07'), 'Sun 07 Feb')
  assert.equal(w.dayNumber('2026-12-07'), 7)
  assert.equal(w.dayNumber('2026-12-31'), 31)
})

test('an item time is shown in the agency zone, "HH:MM" is kept, anything else is left out', () => {
  assert.equal(w.timeText('2026-12-01T05:02:00Z', 'Asia/Kolkata'), '10:32')
  assert.equal(w.timeText('9:05', 'Asia/Kolkata'), '09:05')
  assert.equal(w.timeText('', 'Asia/Kolkata'), '')
  assert.equal(w.timeText('2026-12-01', 'Asia/Kolkata'), '')
  assert.equal(w.timeText('soon', 'Asia/Kolkata'), '')
})

test('"+N more" only when the server left items out, and a task reads with its kind', () => {
  assert.equal(w.moreText(3), '+3 more')
  assert.equal(w.moreText(0), '')
  assert.equal(w.taskLine(task), 'Call: Followed up Ravi')
  assert.equal(w.taskLine({ ...task, kind: '' }), 'Followed up Ravi')
})

test('the overview tooltip names the day, what it went on and every item', () => {
  const tip = w.dayTooltip(day({ tasks: [task], tasksMore: 2, custom: [{ ...entry, status: 'completed' }] }), '2026-12-01', TODAY)
  assert.equal(tip, [
    'Tue 01 Dec: Tasks + Custom report', 'Tasks:', '• Call: Followed up Ravi', '• +2 more', 'Custom report:', '• Sourced 12 welders (Completed)',
  ].join('\n'))
  assert.equal(w.dayTooltip(day(), '2026-12-01', TODAY), 'Tue 01 Dec: No work')
  assert.equal(w.dayTooltip(undefined, '2026-12-20', TODAY), 'Sun 20 Dec: not yet')
})

test('the employee picker: the first person by default, the first again when the pick is gone, null for All employees', () => {
  const people = [{ userId: 'a', name: 'A', days: [] }, { userId: 'b', name: 'B', days: [] }]
  assert.equal(w.pickedPerson(people, '').userId, 'a')
  assert.equal(w.pickedPerson(people, 'b').userId, 'b')
  assert.equal(w.pickedPerson(people, 'gone').userId, 'a')
  assert.equal(w.pickedPerson(people, w.ALL_PEOPLE), null)
  assert.equal(w.pickedPerson([], ''), null)
  const byDate = w.daysByDate({ days: [day(), day({ date: '2026-12-02' })] })
  assert.deepEqual([...byDate.keys()], ['2026-12-01', '2026-12-02'])
})

test('the addresses and the Excel file name, for a month and for a date range', () => {
  assert.equal(w.dailyWorkPath('2026-12'), '/reports/monthly-statement/daily-work?year=2026&month=12')
  assert.equal(w.dailyWorkPath('2026-01'), '/reports/monthly-statement/daily-work?year=2026&month=1')
  const range = { from: '2026-12-01', to: '2026-12-10' }
  assert.equal(w.dailyWorkPath('2026-12', range), '/reports/monthly-statement/daily-work?year=2026&month=12&from_date=2026-12-01&to_date=2026-12-10')
  assert.equal(w.dailyWorkExportPath('2026-12'), '/reports/monthly-statement/daily-work/export?year=2026&month=12')
  assert.equal(w.dailyWorkExportPath('2026-12', range), '/reports/monthly-statement/daily-work/export?year=2026&month=12&from_date=2026-12-01&to_date=2026-12-10')
  assert.equal(w.dailyWorkFileName('2026-12'), 'daily-work-2026-12.xlsx')
  assert.equal(w.dailyWorkFileName('2026-12', range), 'daily-work-2026-12-01-to-2026-12-10.xlsx')
})

test('the screen: the shared S.No, words not bare figures, an All employees overview in its own scroll box, the Excel download', async () => {
  const screen = await read('../src/features/reports/daily-work.tsx')
  assert.match(screen, /<SerialHead \/>/)
  assert.match(screen, /<SerialCell n=\{index \+ 1\} \/>/)
  assert.match(screen, /WORKED_ON_LABEL\[kind\]/)
  assert.match(screen, /All employees/)
  assert.match(screen, /className="rm-scroll dwk-scroll"/)              // the overview scrolls sideways in its own box
  assert.doesNotMatch(screen, /<div className="rm-scroll"[^>]*>\s*<table className="rm-table dwk-days"/)   // the per-person table does not
  assert.match(screen, /downloadApiFile\(dailyWorkExportPath\(month, range\), dailyWorkFileName\(month, range\)\)/)
  for (const label of ['Days on Tasks', 'Days on Custom report', "'Both'", 'No work days']) assert.ok(screen.includes(label), label)
  assert.match(screen, /noWorkDays > 0 \? 'amber'/)
  assert.match(screen, /onClick=\{\(\) => onPick\(person\.userId\)\}/)   // a name in the overview opens that person
})

test('the look uses theme tokens only (dark mode follows) and a phone turns each day into a block', async () => {
  const css = await read('../src/styles/monthly-statement.css')
  const own = css.slice(css.indexOf('.dwk'))
  assert.doesNotMatch(own.replace(/var\(--[a-z0-9-]+, #[0-9a-f]+\)/gi, ''), /#[0-9a-f]{3,6}\b/i)
  assert.match(own, /@media screen and \(max-width: 640px\)[\s\S]*\.rm-table\.dwk-days tbody tr \{ display: grid;/)
  assert.match(own, /\.dwk-items \{[^}]*max-height:[^}]*overflow-y: auto;/)
})
