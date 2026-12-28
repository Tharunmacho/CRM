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
})

test('the words of each kind of day (the Worked on column)', () => {
  assert.deepEqual(w.WORKED_ON_LABEL, { tasks: 'Tasks', custom: 'Custom report', both: 'Both', none: 'No work', off: 'Off', future: '–' })
  assert.equal(w.WORKED_ON_LETTER, undefined)                              // the letter grid is gone
  assert.deepEqual(w.CUSTOM_STATUS_LABEL, { pending: 'Pending', completed: 'Completed' })
})

test('a date reads as "Tue 01 Dec"; the table has it as Date "01 Dec 2026" and Day "Tue"', () => {
  assert.equal(w.dayLabel('2026-12-01'), 'Tue 01 Dec')
  assert.equal(w.dayLabel('2026-12-28'), 'Mon 28 Dec')
  assert.equal(w.dayLabel('2027-02-07'), 'Sun 07 Feb')
  assert.equal(w.dateText('2026-12-01'), '01 Dec 2026')
  assert.equal(w.dateText('2027-02-07'), '07 Feb 2027')
  assert.equal(w.dateText('soon'), 'soon')
  assert.equal(w.weekdayText('2026-12-01'), 'Tue')
  assert.equal(w.weekdayText('2026-12-27'), 'Sun')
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

const counts = (over = {}) => ({ calls: 0, stages: 0, remarks: 0, added: 0, custom: 0, customCompleted: 0, customPending: 0, ...over })
const remark = { at: '2026-12-01T06:00:00Z', kind: 'Remark', text: 'Ravi – joining Monday' }

test('the columns: S.No, Date, Day, Worked on, then Tasks (four kinds and the total) and Custom report (entries, completed, pending)', () => {
  assert.deepEqual(w.FIGURE_COLUMNS.map((c) => c.label), ['Calls', 'Stages completed', 'Remarks', 'Candidates added', 'Task total', 'Entries', 'Completed', 'Pending'])
  assert.deepEqual(w.FIGURE_COLUMNS.map((c) => c.group), ['tasks', 'tasks', 'tasks', 'tasks', 'tasks', 'custom', 'custom', 'custom'])
  assert.deepEqual(w.GROUP_SPAN, { tasks: 5, custom: 3 })
  assert.deepEqual(w.TASK_KIND, { calls: 'Call', stages: 'Stage completed', remarks: 'Remark', added: 'Candidate added' })   // the server's words
})

test('a day\'s figures are the server counts (exact past the 50-item lists), else counted from the lists', () => {
  const capped = day({ tasks: [remark], tasksMore: 54, counts: counts({ remarks: 55 }) })
  assert.deepEqual(w.dayCounts(capped), counts({ remarks: 55 }))
  assert.equal(w.taskTotal(w.dayCounts(capped)), 55)
  assert.equal(w.figure(w.dayCounts(capped), 'taskTotal'), 55)
  const old = day({ tasks: [task, remark, { ...task, kind: 'Stage completed' }], custom: [entry, { ...entry, status: 'completed' }] })
  assert.deepEqual(w.dayCounts(old), counts({ calls: 1, stages: 1, remarks: 1, custom: 2, customCompleted: 1, customPending: 1 }))
  assert.deepEqual(w.dayCounts(undefined), counts())
  assert.deepEqual(w.dayCounts(day({ counts: { calls: -1, remarks: 2.7 } })), counts({ remarks: 2 }))   // junk is never a negative figure
})

test('a person\'s and everyone\'s period figures add up the days (or take the server sum)', () => {
  const a = { userId: 'a', name: 'A', role: 'Recruiter', totals: { taskDays: 2, customDays: 1, bothDays: 0, noWorkDays: 3 },
    days: [day({ counts: counts({ calls: 2 }) }), day({ date: '2026-12-02', counts: counts({ custom: 3, customPending: 3 }) })] }
  assert.deepEqual(w.personCounts(a), counts({ calls: 2, custom: 3, customPending: 3 }))
  const b = { ...a, userId: 'b', counts: counts({ remarks: 9 }) }
  assert.deepEqual(w.personCounts(b), counts({ remarks: 9 }))
  const all = w.everyoneTotals([a, b])
  assert.deepEqual(all.days, { taskDays: 4, customDays: 2, bothDays: 0, noWorkDays: 6 })
  assert.deepEqual(all.counts, counts({ calls: 2, remarks: 9, custom: 3, customPending: 3 }))
})

test('what is behind a figure: the items of that column, and how many the list leaves out', () => {
  const d = day({ tasks: [task, remark], tasksMore: 3, counts: counts({ calls: 1, remarks: 4 }),
    custom: [entry, { ...entry, text: 'Done one', status: 'completed' }], customMore: 0 })
  d.counts.custom = 2; d.counts.customCompleted = 1; d.counts.customPending = 1
  const remarks = w.figureItems(d, 'remarks')
  assert.deepEqual(remarks.items.map((i) => i.text), ['Ravi – joining Monday'])
  assert.equal(remarks.more, 3)
  assert.equal(w.figureItems(d, 'taskTotal').items.length, 2)
  assert.equal(w.figureItems(d, 'taskTotal').more, 3)
  assert.deepEqual(w.figureItems(d, 'customCompleted').items.map((i) => [i.text, i.tag, i.tone]), [['Done one', 'Completed', 'completed']])
  assert.deepEqual(w.figureItems(d, 'customPending').items.map((i) => i.tone), ['pending'])
  assert.equal(w.figureItems(d, 'custom').items.length, 2)
  const column = w.FIGURE_COLUMNS.find((c) => c.key === 'remarks')
  assert.equal(w.figureTooltip(d, column, 'Asia/Kolkata'), ['Tue 01 Dec, Tasks: Remarks 4', '• 11:30 Ravi – joining Monday', '• +3 more', 'Click to see the list'].join('\n'))
  assert.equal(w.figureTooltip(d, w.FIGURE_COLUMNS.find((c) => c.key === 'stages'), 'Asia/Kolkata'), '')   // a zero has no list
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

test('the screen: spreadsheet tables with a two-level heading, a figure per column, a Total row, the list behind a figure, the Excel download', async () => {
  const screen = await read('../src/features/reports/daily-work.tsx')
  assert.match(screen, /<SerialHead rowSpan=\{2\} \/>/)
  assert.match(screen, /<SerialCell n=\{index \+ 1\} \/>/)
  assert.match(screen, /WORKED_ON_LABEL\[kind\]/)
  assert.match(screen, /All employees/)
  for (const heading of ['>Date<', '>Day<', '>Worked on<', '>Employee<', '>Role<', '>Days on<', '>Tasks<', '>Custom report<', '>Total<']) assert.ok(screen.includes(heading), heading)
  assert.match(screen, /colSpan=\{GROUP_SPAN\.tasks\}/)
  assert.match(screen, /colSpan=\{GROUP_SPAN\.custom\}/)
  assert.equal((screen.match(/<tfoot>/g) || []).length, 2)                 // both tables end with a Total row
  assert.equal((screen.match(/className="rm-scroll dwk-scroll"/g) || []).length, 2)   // both scroll sideways in their own box
  assert.match(screen, /className="rm-table dwk-sheet dwk-days"/)
  assert.match(screen, /className="rm-table dwk-sheet dwk-all"/)
  assert.match(screen, /aria-expanded=\{picked\}/)                        // a figure opens its list under the row
  assert.match(screen, /title=\{figureTooltip\(day, column, zone\)\}/)
  assert.match(screen, /<FigureDetail /)
  assert.doesNotMatch(screen, /dwk-letter|WORKED_ON_LETTER|dayTooltip/)
  assert.match(screen, /downloadApiFile\(dailyWorkExportPath\(month, range\), dailyWorkFileName\(month, range\)\)/)
  for (const label of ['Days on Tasks', 'Days on Custom report', "'Both'", 'No work days']) assert.ok(screen.includes(label), label)
  assert.match(screen, /noWorkDays > 0 \? 'amber'/)
  assert.match(screen, /onClick=\{\(\) => onPick\(person\.userId\)\}/)   // a name in the overview opens that person
})

test('the look uses theme tokens only (dark mode follows); a narrow screen scrolls the sheet with S.No and the date pinned', async () => {
  const css = await read('../src/styles/monthly-statement.css')
  const own = css.slice(css.indexOf('.dwk'))
  assert.doesNotMatch(own.replace(/var\(--[a-z0-9-]+, #[0-9a-f]+\)/gi, ''), /#[0-9a-f]{3,6}\b/i)
  assert.match(own, /@media screen and \(max-width: 899px\)[\s\S]*\.dwk-pin-2 \{ position: sticky; left: 56px;/)
  assert.doesNotMatch(own, /dwk-days tbody tr \{ display: grid;/)          // the day table stays a table on a phone
  assert.match(own, /\.dwk-items \{[^}]*max-height:[^}]*overflow-y: auto;/)
  assert.match(own, /tr\.is-nowork > :is\(td, th\) \{ background: color-mix\(in srgb, var\(--warning-fill\)/)
})
