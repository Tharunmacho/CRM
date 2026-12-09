import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('../src/', import.meta.url))
const read = (relative) => readFile(path.join(root, relative), 'utf8')

const SCREENS = [
  ['screens/clients/clients.tsx', 'ops-clients'],
  ['screens/clients/clients.tsx', 'ops-agencies'],
  ['screens/jobs/jobs.tsx', 'ops-jobs'],
  ['screens/users/users.tsx', 'ops-users'],
  ['screens/users/currency-card.tsx', 'ops-currencies'],
  ['screens/inbox/whatsapp.tsx', 'ops-whatsapp'],
  ['features/clients/components/agency-import-dialog.tsx', 'ops-import'],
  ['screens/jobs/order-detail.tsx', 'ops-matched'],
  ['features/reports/fee-collections.tsx', 'ops-fees'],
]

test('every ops table sits under ops-fit and loads the one sheet', async () => {
  for (const [file, cls] of SCREENS) {
    const source = await read(file)
    assert.ok(source.includes(cls), `${file} carries ${cls}`)
    assert.match(source, /@\/styles\/ops-tables\.css/, `${file} imports ops-tables.css`)
  }
})

test('no ops table has a fixed-height scroll box or a country flag in a cell', async () => {
  for (const file of ['screens/clients/clients.tsx', 'screens/jobs/jobs.tsx', 'screens/users/currency-card.tsx']) {
    assert.doesNotMatch(await read(file), /sticky maxHeight|<DataTable[^>]* sticky/, `${file}: the page scrolls`)
  }
  assert.doesNotMatch(await read('screens/clients/clients.tsx'), /<Flag/)
  assert.doesNotMatch(await read('screens/jobs/jobs.tsx'), /<Flag/)
})

test('the column shares of each list add up to 100 per cent, including the actions column', async () => {
  const sum = (source, from, to) => [...source.slice(source.indexOf(from), source.indexOf(to)).matchAll(/width: '(\d+)%'/g)].reduce((n, m) => n + Number(m[1]), 0)
  const actions = { clients: 21, agencies: 15, users: 13 }
  const clients = await read('screens/clients/clients.tsx')
  assert.equal(sum(clients, 'function clientColumns(', 'function ClientTable(') + actions.clients, 100)
  assert.equal(sum(clients, 'function agencyColumns(', 'function AgencyTable(') + actions.agencies, 100)
  assert.equal(sum(await read('screens/jobs/jobs.tsx'), 'function JobTable(', 'function Skeleton('), 100)
  assert.equal(sum(await read('screens/users/users.tsx'), 'const columns: Column<User>[]', 'const toggleStatus') + actions.users, 100)
})

test('the sheet fits, wraps at spaces and uses the shared frame tokens', async () => {
  const css = await read('styles/ops-tables.css')
  assert.match(css, /\.ops-fit \.ui-data-table table \{ width: 100%; min-width: 0; table-layout: fixed; \}/)
  assert.doesNotMatch(css, /\.ui-table-scroll[^}]*overflow(?:-x)?: (?:clip|hidden)/)
  assert.match(await read('styles/data-table.css'), /\.ui-table-scroll \{[^}]*overflow-x: auto;/)
  assert.doesNotMatch(css, /overflow-wrap: anywhere/, 'words are only broken at spaces')
  assert.match(css, /border-radius: var\(--table-frame-radius, 6px\)/)
  assert.match(css, /var\(--table-frame-width, 1px\)/)
  assert.match(css, /var\(--table-column-line/)
  assert.doesNotMatch(css, /border-radius: (10|12|16)px/)
})

test('fee collections keeps every monetary column available in its narrow-screen scroll area', async () => {
  const source = await read('features/reports/fee-collections.tsx')
  assert.match(source, /<colgroup>/)
  assert.equal([...source.matchAll(/fc-low/g)].length, 4)
  const css = await read('styles/ops-tables.css')
  const widths = [...css.matchAll(/col\.fc-\w+ \{ width: (\d+)%; \}/g)].reduce((n, m) => n + Number(m[1]), 0)
  assert.equal(widths, 100)
  assert.match(css, /\.ops-fees \.fee-collection-scroll table \{ min-width: 62rem;/)
  assert.doesNotMatch(css, /\.ops-fees[^{}]*\{ display: none;/)
})

test('client detail: the jobs and their candidates are two shared ops tables, each with its Excel download, filling their panels', async () => {
  const source = await read('screens/clients/client-detail.tsx')
  assert.match(source, /@\/styles\/ops-tables\.css/)
  assert.match(source, /<Panel flush className="cd-jobs tb-blue ops-fit">/)
  assert.match(source, /<Panel flush className="cd-candidates tb-blue ops-fit"/)
  assert.doesNotMatch(source, /<table|cd-cands|cd-order-list/, 'no hand-made table or job boxes: the shared DataTable')
  assert.equal([...source.matchAll(/<DataTable\b/g)].length, 2)
  assert.doesNotMatch(source, /serial=\{false\}/)
  assert.equal(source.match(/<ExcelButton table=/g).length, 2)
  const sum = (from, to) => [...source.slice(source.indexOf(from), source.indexOf(to)).matchAll(/width: '(\d+)%'/g)].reduce((n, m) => n + Number(m[1]), 0)
  assert.equal(sum('const jobColumns', 'const candidateColumns'), 100)
  assert.equal(sum('const candidateColumns', 'const jobsExcel'), 100)
  for (const view of ['jobView', 'candidateView']) {
    assert.ok(source.includes('onView={' + view + '.onView}'))
    assert.ok(source.includes(view + '.rows()'))
  }
  const css = await read('styles/ops-tables.css')
  const scoped = ':is(.ops-jobs, .ops-matched, .cd-jobs, .cd-candidates)'
  assert.ok(css.includes(scoped + ' .ui-table-scroll { overflow-x: auto; }'))
  assert.ok(css.includes(scoped + ' .ui-data-table .ui-table-scroll > table { min-width: max(var(--job-table-min), var(--tbl-min, 0px)); }'))
})
