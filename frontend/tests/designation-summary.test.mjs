import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(...relatives) {
  const parts = await Promise.all(relatives.map(async (relative) => (await readFile(new URL(relative, import.meta.url), 'utf8')).replace(/^import .*$/gm, '')))
  const { outputText } = ts.transpileModule(parts.join('\n'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}

const f = await load(
  '../src/features/clients/client-search.ts', '../src/features/clients/client-label.ts', '../src/features/jobs/job-search.ts',
  '../src/features/jobs/job-form.ts', '../src/features/jobs/designation-summary.ts',
)
const read = (relative) => readFile(new URL(relative, import.meta.url), 'utf8')

const designations = [
  { id: 'd1', title: 'Welder (6G)' },
  { id: 'd2', title: 'cook' },
  { id: 'd3', title: ' Cook ' },
  { id: 'd4', title: 'Electrician' },
  { id: 'd5', title: 'Driver' },
]
const companies = { c1: 'Gulf Build', c2: 'Al Noor', c3: 'Zeta Foods', c4: 'Beta Hotels' }
const orders = [
  { id: 'o1', designationId: 'd1', companyId: 'c1', status: 'open', openings: 5 },
  { id: 'o2', designationId: 'd1', companyId: 'c2', status: 'open', openings: 3 },
  { id: 'o3', designationId: 'd1', companyId: 'c1', status: 'closed', openings: 9 },
  { id: 'o4', designationId: 'd2', companyId: 'c3', status: 'open', openings: 4 },
  { id: 'o5', designationId: 'd3', companyId: 'c4', status: 'on_hold', openings: 6 },
  { id: 'o6', designationId: 'd4', companyId: 'c2', status: 'filled', openings: 2 },
  { id: 'o7', designationId: 'gone', companyId: 'c1', status: 'open', openings: 1 },
]
const deployed = { o1: 2, o2: 5, o4: 0 }
const summary = (list = orders) => f.designationSummary(designations, list, (id) => deployed[id] ?? 0, (id) => companies[id])

test('one row per designation with a job: open vacancies, orders and clients', () => {
  const rows = summary()
  const welder = rows.find((row) => row.id === 'd1')
  // o1: 5 - 2 = 3; o2: 3 openings but 5 deployed -> 0; closed o3 does not count.
  assert.deepEqual(welder, { id: 'd1', ids: ['d1'], title: 'Welder (6G)', vacancies: 3, openOrders: 2, orders: 3, clients: ['Al Noor', 'Gulf Build'] })
  assert.equal(rows.some((row) => row.id === 'd5'), false, 'a designation without a job is not listed')
})

test('titles differing only by case or spacing are one row under the first saved one', () => {
  const cook = summary().find((row) => row.title === 'cook')
  assert.deepEqual(cook, { id: 'd2', ids: ['d2', 'd3'], title: 'cook', vacancies: 4, openOrders: 1, orders: 2, clients: ['Beta Hotels', 'Zeta Foods'] },
    'an on-hold job has no open vacancies but is counted as an order')
  assert.deepEqual([...f.sameDesignationIds('d3', designations)].sort(), ['d2', 'd3'])
  assert.deepEqual([...f.sameDesignationIds('gone', designations)], ['gone'], 'an unknown id stands for itself')
  assert.deepEqual([...f.sameDesignationIds('', designations)], [])
})

test('most open vacancies first, then A to Z; a job with an unknown designation still shows', () => {
  const rows = summary()
  assert.deepEqual(rows.map((row) => [row.title, row.vacancies]), [['cook', 4], ['Welder (6G)', 3], [f.UNKNOWN_TITLE, 1], ['Electrician', 0]])
  assert.equal(rows.find((row) => row.title === f.UNKNOWN_TITLE).id, 'gone')
  const tie = f.designationSummary([{ id: 'b', title: 'Mason' }, { id: 'a', title: 'carpenter' }],
    [{ id: 'x', designationId: 'b', companyId: 'c1', status: 'open', openings: 2 }, { id: 'y', designationId: 'a', companyId: 'c1', status: 'open', openings: 2 }], () => 0, () => 'C')
  assert.deepEqual(tie.map((row) => row.title), ['carpenter', 'Mason'])
  assert.deepEqual(summary([]), [])
})

test('the search finds a designation by name; the cells read plainly', () => {
  const rows = summary()
  assert.deepEqual(f.filterDesignations(rows, 'WELD').map((row) => row.id), ['d1'])
  assert.deepEqual(f.filterDesignations(rows, 'gulf'), [], 'only the designation name is searched')
  assert.equal(f.filterDesignations(rows, '  ').length, rows.length)
  assert.equal(f.clientsText([]), '—')
  assert.equal(f.clientsText(['A', 'B']), 'A, B')
  assert.equal(f.clientsText(['A', 'B', 'C', 'D']), 'A, B +2 more')
  assert.equal(f.ordersText(2, 5), '2 open of 5')
})

test('the Jobs page opens on the designations; a designation (?designation=) lists its jobs and New job starts with it', async () => {
  const page = await read('../src/screens/jobs/jobs.tsx')
  const table = page.slice(page.indexOf('function DesignationTable('), page.indexOf('const DESIGNATION_EXCEL'))
  assert.deepEqual([...table.matchAll(/header: '([^']+)'/g)].map((match) => match[1]), ['Designation', 'Open vacancies', 'Orders', 'Clients', 'Actions'])
  assert.equal([...table.matchAll(/width: '(\d+)%'/g)].reduce((sum, match) => sum + Number(match[1]), 0), 100)
  assert.match(table, /<Link to=\{linkTo\(row\)\} state=\{FROM_TITLES\} className="js-title-link"/, 'the designation is a real link')
  assert.match(table, /onRowClick=\{onOpen\}/, 'the row opens it too (Enter and Space included)')
  assert.match(page, /const selectedId = params\.get\('designation'\) \?\? ''/)
  assert.match(page, /new URLSearchParams\(\{ designation: row\.id \}\)/)
  assert.match(page, /All designations<\/Link>/)
  assert.match(page, /useExcelDownload\(\(\) => excelTable\(excelFileName\('Jobs by designation'\), DESIGNATION_EXCEL, titles, 'Designations'\)\)/)
  assert.match(page, /<NewJobDialog designationId=\{savedTitle\?\.id\} onClose=\{\(\) => setAdding\(false\)\} \/>/)
  assert.doesNotMatch(page, /legacyJobsQuery|>Show all|Search to find a job/, 'no search-first hero')
  const panel = await read('../src/features/jobs/components/job-details-panel.tsx')
  assert.match(panel, /useState<'title' \| 'details'>\(preset \? 'details' : 'title'\)/, 'with the designation chosen the popup opens on the details')
  assert.match(panel, /afterCreate\(form\.title, ids, madeTitleId\.current\)/)
})
