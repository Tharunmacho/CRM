import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'

const root = fileURLToPath(new URL('../', import.meta.url))
const read = (relative) => readFile(path.join(root, 'src', relative), 'utf8')
const rule = (css, selector) => {
  const at = css.indexOf(selector)
  assert.ok(at >= 0, selector)
  return css.slice(at, css.indexOf('}', at))
}

test('the shared DataTable header preserves label case on one line with bold on-primary text', async () => {
  const css = await read('styles/data-table.css')
  const head = rule(css, ':root:root .ui-data-table.is-grid thead th {')
  const sortButton = rule(css, ':root:root .ui-data-table.is-grid th button {')
  assert.match(sortButton, /text-align: inherit;[^}]*text-transform: inherit;/)
  for (const part of ['height: 44px', 'padding: 0 14px', 'font-size: 11.5px', 'font-weight: 700', 'letter-spacing: .05em', 'text-transform: none', 'white-space: nowrap', 'color: var(--on-primary)', 'background: var(--primary)']) assert.ok(head.includes(part), part)
  assert.match(css, /thead tr \{ border: 0; background: var\(--primary\); \}/)
  assert.match(css, /\.ui-data-table\.is-grid\.is-compact thead th \{ height: 44px;/)
  assert.match(css, /thead :is\(button, a, input, \[tabindex\]\):focus-visible \{ outline: 2px solid var\(--on-primary\)/)
  assert.match(css, /thead \.custom-checkbox:is\(:checked, :indeterminate\) \{[^}]*var\(--on-primary\)/)
})

test('the shared DataTable rows: 56px, 14px padding, a 1px line under every row including the last, hover tint, only a light column line in the body', async () => {
  const css = await read('styles/data-table.css')
  const cell = rule(css, ':root:root .ui-data-table.is-grid tbody td {')
  for (const part of ['height: 56px', 'padding: 8px 14px', 'vertical-align: middle', 'border-bottom: var(--table-line-width) solid var(--table-line)']) assert.ok(cell.includes(part), part)
  assert.doesNotMatch(cell, /border-(right|left)/, 'the column line is its own lighter rule, not part of the row rule')
  assert.match(css, /tbody td:not\(:last-child\) \{ border-right: var\(--table-line-width\) solid var\(--table-column-line\); \}/)
  assert.match(css, /th:is\(\.is-index, :has\([^{]*\) \{ padding-inline: 8px; \}/, 'the S NO header shares the 8px edge with its cells')
  assert.doesNotMatch(css, /tbody tr:last-child > td \{ border-bottom: 0/)
  assert.match(css, /tbody tr:hover \{ background: color-mix\(in srgb, var\(--primary\) 5%/)
  assert.match(css, /td \.ui-button \{ height: 36px; min-height: 36px; \}/)
  assert.match(css, /:is\(th, td\):first-child \{ padding-left: 14px; \}/)
})

test('shared rows and headings use the native table inside a focusable horizontal scroll area', async () => {
  const table = await read('shared/ui/table.tsx')
  assert.match(table, /<div ref=\{scrollRef\} tabIndex=\{0\}[^>]*ui-table-scroll[^>]*>\s*<table/)
  assert.match(table, /<thead>/)
  assert.match(table, /scope="col"/)
  assert.match(table, /data-label=\{col\.header\}/)
  assert.doesNotMatch(table, /ui-table-stack-/)
  const css = await read('styles/data-table.css')
  assert.match(css, /\.ui-table-scroll \{[^}]*overflow-x: auto;[^}]*overscroll-behavior-x: contain;/)
  assert.match(css, /@container data-table \(max-width: 1279px\)[^{]*\{[^}]*min-width: var\(--tbl-min, 0\); table-layout: auto;/)
  assert.match(css, /@container data-table \(max-width: 1279px\)[\s\S]*?td \.ui-button \{ height: 40px; min-height: 40px;/)
  assert.doesNotMatch(css + await read('styles/depth.css'), /ui-table-stack-|content: attr\(data-label\)/)
})

test('print can lay out the whole shared table across pages', async () => {
  const css = await read('styles/data-table.css')
  const print = css.slice(css.indexOf('@media print'), css.indexOf('/* ---------- loading skeleton'))
  assert.match(print, /\.ui-table-scroll \{ max-height: none !important; overflow: visible; \}/)
  assert.match(print, /\.ui-table-scroll > table \{ width: 100%; min-width: 0; table-layout: auto; \}/)
  assert.match(print, /\.ui-table-scroll\.is-sticky thead th \{ position: static; \}/)
})

// Set CHROME_BIN to a Chromium executable for the layout check. The fixture serves only the shared styles.
test('mobile grid and plain table columns scroll into view with their headings and actions', { skip: !process.env.CHROME_BIN }, async () => {
  const styles = await Promise.all(['depth', 'table-default', 'data-table', 'table-theme', 'ops-tables', 'users-v2', 'reports-v2', 'clients', 'fee-collections'].map(name => read(`styles/${name}.css`)))
  const layouts = {
    'is-grid': ['rv-table ops-fit tb-blue', 'ui-data-table is-grid', 'ui-table-scroll', 'is-fixed'],
    'is-plain': ['uv ops-users ops-fit tb-blue', 'ui-data-table is-plain', 'ui-table-scroll', 'is-fixed'],
    'client-jobs': ['ui-panel cd-jobs tb-blue ops-fit', 'ui-data-table is-grid', 'ui-table-scroll', 'is-fixed'],
    'client-candidates': ['ui-panel cd-candidates tb-blue ops-fit', 'ui-data-table is-grid', 'ui-table-scroll', 'is-fixed'],
    fees: ['fee-collections', 'fee-collection-table ops-fees', 'fee-collection-scroll', ''],
  }
  function fixture(mode) {
    const [main, panel, scroll, table] = layouts[mode]
    const headings = mode === 'fees'
      ? ['S.No', 'Candidate', 'Invoice', 'Service fee', 'GST', 'Agreed total', 'Invoiced', 'Received', 'Balance', 'Payment status', 'Manage']
      : ['S.No', 'Name', 'Location', 'Actions']
    const cellClass = i => ['ui-serial-cell is-pin-start', 'is-pin-start'][i] || (i === headings.length - 1 ? 'ui-actions-cell is-pin-end' : '')
    const attr = i => `class="${cellClass(i)}" style="${i === 0 ? 'left:0' : i === 1 ? 'left:56px' : 'right:0'}"`
    return `<!doctype html><meta charset="utf-8"><style>
      * { box-sizing: border-box } body { margin: 0 } ${styles.join('\n')}
      </style><main class="workspace ${main}"><div class="${panel}">
      <div class="${scroll}" tabindex="0"><table class="${table}" style="--tbl-min: 1440px">
        <thead><tr>${headings.map((label, i) => `<th ${attr(i)}>${label}</th>`).join('')}</tr></thead>
        <tbody><tr>${headings.map((label, i) => `<td ${attr(i)} data-label="${label}">${i === headings.length - 1 ? '<button>Open</button>' : i + 1}</td>`).join('')}</tr></tbody>
      </table></div></div></main>`
  }
  const widths = [320, 390, 767, 1023, 1279]
  const frames = widths.flatMap(width => Object.keys(layouts).map(mode =>
    `<iframe title="${mode} ${width}" style="width:${width}px;height:200px;border:0" src="/${mode}"></iframe>`)).join('')
  const runner = `<!doctype html><body>${frames}<script>
    window.onload = () => {
      const failures = []
      for (const frame of document.querySelectorAll('iframe')) {
        const doc = frame.contentDocument
        const view = frame.contentWindow
        const scroll = doc.querySelector('.ui-table-scroll, .fee-collection-scroll')
        const table = doc.querySelector('table')
        const row = table.tBodies[0].rows[0]
        const head = table.tHead.rows[0]
        const check = (ok, label) => { if (!ok) failures.push(frame.title + ' ' + label) }
        check(view.getComputedStyle(table).display === 'table', 'table layout')
        check(view.getComputedStyle(head).display === 'table-row' && head.offsetHeight > 0, 'visible headings')
        check(view.getComputedStyle(row).display === 'table-row', 'row layout')
        check([...row.cells].every((cell, i) => view.getComputedStyle(cell).display === 'table-cell'
          && cell.offsetWidth > 0 && cell.dataset.label === head.cells[i].textContent
          && Math.abs(cell.getBoundingClientRect().left - head.cells[i].getBoundingClientRect().left) < 1), 'aligned columns')
        check(doc.documentElement.scrollWidth === doc.documentElement.clientWidth, 'contained overflow')
        const location = row.cells[2]
        scroll.scrollLeft = location.offsetLeft + (location.offsetWidth - scroll.clientWidth) / 2
        const middle = location.getBoundingClientRect()
        check(doc.elementFromPoint(middle.x + middle.width / 2, middle.y + middle.height / 2) === location, 'reachable middle column')
        scroll.scrollLeft = scroll.scrollWidth
        if (view.innerWidth <= 767 || scroll.scrollWidth > scroll.clientWidth) check(scroll.scrollLeft > 0, 'horizontal scrolling')
        const button = row.querySelector('button')
        const rect = button.getBoundingClientRect()
        check(doc.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === button, 'reachable row action')
      }
      const result = new XMLHttpRequest()
      result.open('GET', '/result?failures=' + encodeURIComponent(failures.join(', ')), false)
      result.send()
    }
    </script>`
  let report
  const result = new Promise(resolve => { report = resolve })
  const server = createServer((request, response) => {
    if (request.url.startsWith('/result?')) {
      response.writeHead(204).end()
      report(new URL(request.url, 'http://localhost').searchParams.get('failures'))
      return
    }
    response.setHeader('Content-Type', 'text/html; charset=utf-8')
    if (request.url === '/') return response.end(runner)
    if (Object.hasOwn(layouts, request.url.slice(1))) return response.end(fixture(request.url.slice(1)))
    response.writeHead(404).end()
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  let timer
  try {
    const browser = spawn(process.env.CHROME_BIN, [
      '--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run', '--no-proxy-server', '--dump-dom',
      `http://127.0.0.1:${server.address().port}/`,
    ], { cwd: root, windowsHide: true, stdio: 'ignore' })
    const startup = new Promise((_, reject) => {
      browser.once('error', reject)
      browser.once('exit', code => reject(new Error(`Browser exited before reporting (code ${code})`)))
      timer = setTimeout(() => reject(new Error('Browser did not report its layout within 60 seconds')), 60_000)
    })
    browser.unref()
    assert.equal(await Promise.race([result, startup]), '')
  } finally {
    clearTimeout(timer)
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('the shared table has no explanatory captions: no "Showing" word in the pager, no help line under an empty filter, titles on cut headers', async () => {
  const table = await read('shared/ui/table.tsx')
  assert.doesNotMatch(table, /pagination-label/)
  assert.doesNotMatch(table, /Remove a filter to see more results/)
  assert.match(table, /title=\{col\.header\}/)
  assert.match(table, /!col\.actions && col\.align === 'text' \? 'text' : 'center'/) // every column is centred; only align: 'text' keeps its cell left
})

test('the default table theme preserves label case and uses low-specificity token rules after the old skin', async () => {
  const css = await read('styles/table-default.css')
  const head = rule(css, 'thead th {')
  for (const part of ['height: 44px', 'padding: 0 14px', 'background: var(--primary)', 'color: var(--on-primary)', 'font-size: 11.5px', 'font-weight: 700', 'letter-spacing: .05em', 'text-transform: none', 'white-space: nowrap']) assert.ok(head.includes(part), part)
  assert.match(css, /height: 56px;[^}]*border-bottom: var\(--table-line-width\) solid var\(--table-line\)/)
  assert.match(css, /@media \(min-width: 1280px\)/)
  assert.match(css, /:where\(:not\(\.ui-data-table\.is-grid table\)\)/)
  assert.doesNotMatch(css, /#[0-9a-fA-F]{3,6}\b/)
  const main = await read('main.tsx')
  assert.ok(main.indexOf("./styles/table-default.css") > main.indexOf("./styles/skin.css"))
  assert.ok(main.indexOf("./styles/table-default.css") > main.indexOf("./styles/depth.css"))
})
