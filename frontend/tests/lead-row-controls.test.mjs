import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom/server.js'

const src = fileURLToPath(new URL('../src/', import.meta.url))
const bundle = await build({
  stdin: { contents: `
    export { DbTable, SERIAL_WIDTH } from './features/candidates/components/db-table'
    export { fitColumns } from './features/candidates/components/column-fit'
    export { leadColumns } from './features/leads/components/lead-column-definitions'
  `, resolveDir: src },
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  alias: { '@': src }, external: ['react', 'react-dom', 'react/jsx-runtime', 'react-router-dom', 'lucide-react'],
  loader: { '.css': 'empty' }, logLevel: 'silent',
})
const require = createRequire(import.meta.url)
const runtime = require('react/jsx-runtime')
const inputs = new Map()
const capture = create => (type, props, key) => {
  if (typeof type === 'string' && props['aria-label']) inputs.set(props['aria-label'], props)
  return create(type, props, key)
}
const module = { exports: {} }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(id => id === 'react/jsx-runtime'
  ? { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) } : require(id), module, module.exports)
const { DbTable, leadColumns, fitColumns, SERIAL_WIDTH } = module.exports
const rows = ['Asha', 'Dev'].map(name => ({ id: name, name, status: 'new', matchedCandidateId: name + '-match' }))
const context = { me: { id: 'admin', role: 'admin' }, userById: () => undefined, gate: 'open' }
const columns = leadColumns(context, [{ key: 'trade', label: 'Trade' }]).filter(col => ['resume', 'x:trade', 'actions'].includes(col.key))
const cells = (html, tag) => [...html.matchAll(new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?</${tag}>`, 'g'))].map(match => match[0])
function render(component, props) {
  inputs.clear()
  return renderToStaticMarkup(React.createElement(StaticRouter, null, React.createElement(component, props)))
}
function table(props) {
  return render(DbTable, { rows, columns, rowKey: lead => lead.id, variant: 'grid', fit: true, selectable: true,
    expandedIds: ['Asha'], onToggleExpand: assert.fail, renderExpanded: () => 'All lead fields', label: 'Leads', ...props })
}

test('S.No counts leads across pages and Actions contains every row control in fitted and wide tables', () => {
  for (const fit of [true, false]) {
    let selected, expanded
    const html = table({ fit, serialStart: 25, controlsColumn: 'actions', selected: ['other-page', 'Asha'],
      onSelectedChange: ids => { selected = ids }, onToggleExpand: id => { expanded = id } })
    const headers = cells(html, 'th')
    assert.match(headers[0], />S\.No<\/th>$/)
    assert.match(headers.at(-1), /Select all rows on this page[\s\S]*Actions/)
    const body = cells(html.split('<tbody>')[1], 'tr')
    assert.equal(body.length, 3)
    for (const [index, lead] of rows.entries()) {
      const row = cells(body[index * 2], 'td')
      assert.equal(row.length, headers.length)
      assert.match(row[0], new RegExp(`>${26 + index}</td>$`))
      assert.doesNotMatch(row.slice(0, -1).join(''), /Select this row|all fields|More actions for/)
      assert.match(row.at(-1), /all fields[\s\S]*Select this row[\s\S]*More actions for/)
      assert.ok(row.at(-1).includes('More actions for ' + lead.name))
      assert.ok(row.some(cell => cell.includes('/candidates/' + lead.matchedCandidateId + '/application')))
    }
    assert.ok(body[1].includes(`colSpan="${headers.length}"`))
    inputs.get('Select all rows on this page').onChange({ target: { checked: true } })
    assert.deepEqual(selected, ['other-page', 'Asha', 'Dev'])
    inputs.get('Select this row').onChange({ target: { checked: true } })
    assert.deepEqual(selected, ['other-page', 'Asha', 'Dev'])
    inputs.get('Hide all fields').onClick()
    assert.equal(expanded, 'Asha')
    table({ fit, serialStart: 25, controlsColumn: 'actions', selected, onSelectedChange: ids => { selected = ids } })
    inputs.get('Select all rows on this page').onChange({ target: { checked: false } })
    assert.deepEqual(selected, ['other-page'])
  }
})

test('staff retain expand and the menu, and other fit-table callers retain first-cell controls', () => {
  const staff = table({ controlsColumn: 'actions', serialStart: 0, selectable: false })
  assert.doesNotMatch(staff, /Select (all rows|this row)/)
  assert.match(cells(staff, 'th').at(-1), />Actions<\/th>/)
  const first = cells(cells(staff.split('<tbody>')[1], 'tr')[0], 'td')
  assert.match(first[0], />1<\/td>/)
  assert.match(first.at(-1), /Hide all fields[\s\S]*More actions for Asha/)
  const legacy = table({})
  assert.doesNotMatch(legacy, /db-th-serial/)
  assert.match(cells(legacy, 'th')[0], /Select all rows on this page/)
  assert.match(cells(legacy, 'td')[0], /Hide all fields[\s\S]*Select this row/)
})

test('the Leads screen always uses the grid with the returned page offset', async () => {
  const screen = await readFile(new URL('../src/screens/leads/leads.tsx', import.meta.url), 'utf8')
  assert.match(screen, /const serialStart = \(data\.page\?\.page \?\? page\) \* \(data\.page\?\.pageSize \?\? pageSize\)/)
  assert.match(screen, /<DbTable<Lead>\s+serialStart=\{serialStart\} controlsColumn="actions"/)
  assert.match(screen, /variant="grid" fit=\{!fit\.wide\} overflow=\{!fit\.fits\}/)
  assert.doesNotMatch(screen, /\b(?:LeadCards|ViewToggle|readView|saveView|forceCards|showCards)\b/)
})

test('the Lead Sheet renders native rows and scrolls at their minimum widths on narrow screens', () => {
  const all = leadColumns(context)
  for (const [width, wide] of [[360, false], [900, false], [1440, false], [360, true]]) {
    const fit = fitColumns(all, width - SERIAL_WIDTH, { actions: true, __wide: wide })
    const visible = all.filter(column => fit.keys.includes(column.key))
    const html = table({ columns: visible, serialStart: 25, controlsColumn: 'actions', expandedIds: [], fit: !fit.wide, overflow: !fit.fits })
    assert.match(html, /<div class="db-scroll"[^>]*role="region"[^>]*><table class="db-tbl is-grid/)
    assert.doesNotMatch(html, /db-mini|ld-card|db-view-toggle/)
    const headers = cells(html, 'th')
    assert.match(headers[0], />S\.No<\/th>/)
    assert.match(headers.at(-1), /Select all rows on this page[\s\S]*Actions/)
    const body = cells(html.split('<tbody>')[1], 'tr')
    assert.equal(body.length, rows.length)
    for (const [index, row] of body.entries()) {
      const data = cells(row, 'td')
      assert.equal(data.length, headers.length)
      assert.ok(data[0].endsWith('>' + (26 + index) + '</td>'))
      assert.match(data.at(-1), /Show all fields[\s\S]*Select this row[\s\S]*More actions for/)
    }
    const tableTag = html.match(/<table\b[^>]*>/)[0]
    if (width === 1440) {
      assert.doesNotMatch(tableTag, /is-overflow|min-width/)
    } else {
      const widths = [SERIAL_WIDTH, ...visible.map(column => column.width)]
      const total = widths.reduce((sum, value) => sum + value, 0)
      assert.ok(total > width)
      assert.ok(tableTag.includes('min-width:' + total + 'px'))
      assert.deepEqual([...html.matchAll(/<col style="width:(\d+)px"/g)].map(match => Number(match[1])), widths)
      if (!wide) assert.match(tableTag, /is-fit is-overflow/)
    }
  }
})
