import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

/*
 * The owner's Reports rules, read from the source of the screens: the Task report has no Completed / Stopped switch (its two period cards carry the
 * comparison), Task and Lead share the recruiter roster, and Attendance uses its employee scope for the board, month and export.
 */
const read = (path) => readFile(new URL(`../src/features/daily-report/${path}`, import.meta.url), 'utf8')
const withoutComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1')

test('the Task report has no Completed view switch: two period cards, the waiting matrix without Stuck, the stage table, the longest waiting', async () => {
  const task = withoutComments(await read('report-task.tsx'))
  for (const gone of ['STAGE_MODES', 'StageMode', 'dwr-seg', 'aria-pressed', 'localStorage', 'OctagonX', 'flow.total.completed', 'item.completed', 'LostReasonsPanel', 'Where candidates are lost'])
    assert.ok(!task.includes(gone), `${gone} must be gone from the Task report`)
  assert.ok(task.includes("'Work done'") && task.includes("'Waiting now'"), 'the main table is the work done, the second one where candidates are now')
  assert.deepEqual([...task.matchAll(/label: '([^']+)', value: numberText\(summary\./g)].map((x) => x[1]), ['Stages completed', 'Stopped or lost'])
  assert.doesNotMatch(task, /dwm-h-name">(Stuck|Lost)</)
  const heads = [...task.slice(task.indexOf('<caption className="rp-sr">Stage by stage')).matchAll(/<th scope="col"[^>]*>([^<]+)<\/th>/g)].map((x) => x[1])
  assert.deepEqual(heads, ['Stage'])
  assert.ok(task.includes("['Completed', 'Pending', 'Declined', 'Rejected', 'All']"))
  assert.match(task, /insight\?\.taskStageCounts/)
  assert.match(task, /onDrill\(metric, picked \|\| null\)/)
})

test('both reports share one toolbar: the period (with a custom range), recruiter and client filters and the Live label', async () => {
  const page = await read('daily-report-page.tsx')
  assert.ok(!/periodMatters|PeriodRow|clientOptions/.test(page))
  assert.match(page, /client: 'all'/)
  const bar = await read('daily-report-toolbar.tsx')
  assert.match(bar, /Custom range/)
  assert.match(bar, /<DatePicker/)
  assert.ok(bar.includes('{props.live}'), 'the Live label stays on every tab')
  assert.match(bar, /Filter stage activity by client/)
  assert.match(page, /client: view === 'daily' \? client : 'all'/)
  assert.match(bar, /aria-label="From"/)
  assert.match(bar, /aria-label="To"/)
  assert.ok(!/rp-toolbar-note|Compared with/.test(bar), 'no explanation line under the toolbar')
  const header = await read('reports-header.tsx')
  assert.ok(!/<p/.test(header) && header.includes('title="Reports"'), 'the header is the title only')
})

test('the reports carry no explanatory paragraphs, legends or helper sentences', async () => {
  for (const file of ['report-task.tsx', 'report-lead.tsx', 'report-lists.tsx', 'daily-report-toolbar.tsx', 'reports-header.tsx']) {
    const source = withoutComments(await read(file))
    assert.ok(!/<p[ >]/.test(source.replace(/<p className="dwb-none[^>]*>[^<]*<\/p>/g, '').replace(/<p className="dwr-quiet">[^<]*<\/p>/g, '')), `${file}: no paragraph`)
    assert.ok(!/<footer|legend|rp-foot/.test(source), file)
  }
})

test('Task and Lead share the recruiter roster, and report screens use the shared Administrator rules', async () => {
  for (const file of ['report-task.tsx', 'lead-matrix.ts', 'daily-report-page.tsx']) assert.match(withoutComments(await read(file)), /reportPeople\(/, file)
  for (const file of ['daily-report-view.ts', 'lead-matrix.ts', 'report-task.tsx', 'report-lead.tsx', 'report-attendance-tab.tsx'])
    assert.ok(!/role\s*(===|!==)\s*'admin'/.test(withoutComments(await read(file))), file)
})

test('Attendance opens on own records for staff and offers the employee roster to Admin and MD', async () => {
  const src = fileURLToPath(new URL('../src/', import.meta.url))
  const bundle = await build({
    entryPoints: [src + 'features/daily-report/report-attendance-tab.tsx'], bundle: true, write: false,
    platform: 'node', format: 'cjs', jsx: 'automatic', alias: { '@': src }, loader: { '.css': 'empty' },
    define: { 'import.meta.env': '{}' },
    external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react', '*/crm-store', './use-attendance-data'],
  })
  const users = [
    { id: 'asha', role: 'staff', name: 'Asha', active: true },
    ...['Sangeetha', 'Srivathsala', 'Yuvaraj', 'Gayathri', 'Sudhagar'].map(name =>
      ({ id: name.toLowerCase(), role: 'staff', name, active: true })),
    { id: 'md', role: 'manager', name: 'Director', active: true },
    { id: 'former', role: 'staff', name: 'Former recruiter', active: false },
    { id: 'deleted', role: 'staff', name: 'Deleted recruiter', deleted: true },
    { id: 'admin', role: 'admin', name: 'Administrator', active: true },
  ]
  const require = createRequire(import.meta.url)
  const loadTab = new Function('require', 'module', 'exports', bundle.outputFiles[0].text)
  for (const me of users.filter(user => user.active)) {
    const scopes = {}
    const hooks = {
      useDayAttendance: (_date, staff) => {
        scopes.day = staff
        const roster = users.filter(user => user.active && (!staff || user.id === staff))
        return { attendance: { staff: roster.map(user => ({
          userId: user.id, role: user.role, name: user.name, active: true,
          attendance: { sessions: [] },
        })) } }
      },
      useMonthAttendance: (_month, staff) => { scopes.month = staff; return { loading: true } },
    }
    const resolve = id => id.endsWith('/crm-store') ? { useStore: () => ({ me, users }) }
      : id === './use-attendance-data' ? hooks : require(id)
    const compiled = { exports: {} }
    loadTab(resolve, compiled, compiled.exports)
    const html = renderToStaticMarkup(React.createElement(compiled.exports.AttendanceReportTab))
    const options = [...html.matchAll(/<option value="([^"]*)"[^>]*>/g)].map(match => match[1])
    const self = me.role === 'staff'
    assert.equal(html.includes('aria-label="Recruiter"'), !self, me.role)
    assert.deepEqual(scopes, self ? { day: me.id, month: me.id } : { day: '', month: '' }, me.role)
    assert.deepEqual(options, self ? [] : ['', 'sudhagar', 'gayathri', 'yuvaraj', 'srivathsala', 'sangeetha', 'asha', 'md', 'former'], me.role)
    const board = html.match(/<table[^>]+aria-label="Login and logout for the day">([\s\S]*?)<\/table>/)?.[1] ?? ''
    const order = [...board.matchAll(/>(Sudhagar|Gayathri|Yuvaraj|Srivathsala|Sangeetha|Asha|Director|Administrator)</g)].map(match => match[1])
    const expectedBoard = self ? (me.id === 'sudhagar' ? [] : [me.name]) : ['Gayathri', 'Yuvaraj', 'Srivathsala', 'Sangeetha', 'Asha']
    assert.deepEqual(order, expectedBoard, me.name)
  }
})

test('the matrix fits its panel: fixed layout, a slim Recruiter column, short stage headings', async () => {
  const task = await read('report-task.tsx')
  assert.match(task, /const NAME_WIDTH = 1[0-7]\d\b/)
  assert.match(task, /Array\.from\(\{ length: 14 \}/)
  assert.ok(task.includes('is-matrix'))
  assert.ok((await read('report-lead.tsx')).includes('is-matrix'))
  const css = await readFile(new URL('../src/styles/report-tables.css', import.meta.url), 'utf8')
  assert.match(css, /table\.dwm-table \{[^}]*table-layout: fixed/)
})
