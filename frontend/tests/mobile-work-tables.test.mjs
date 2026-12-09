import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import test from 'node:test'
import { promisify } from 'node:util'

// Load production CSS in a narrow frame without starting the CRM or loading candidate data.
const cases = [
  ['Travelled', 'tv', 'tv-table-card', 'tv-table-wrap', 'tv-table'],
  ['Job requirements', 'jr', 'jr-panel', 'jr-scroll', 'jr-table', 'width:1040px'],
  ['Requirement form', 'jrf', 'jrf-section', 'jrf-scroll', 'jrf-table'],
  ['To-do sheet', 'td', 'td-card', 'td-gridwrap', 'td-grid', '--td-min:940px'],
  ['To-do report', 'td', 'td-sec', 'td-table-wrap', 'td-table td-report-table'],
  ['To-do team', 'td', 'td-report-card', 'td-team-scroll', 'td-team-table'],
  ['Import files', 'ic-card-body', 'ic-files-block', 'ic-files-wrap', 'ic-files'],
  ['Education and experience', 'af', 'aff', 'aff-row-scroll', 'aff-row-table'],
  ['Application preview', 'af', 'af-rowtable', 'af-table-scroll', 'af-paper-table'],
  ['Recruitment tracking', 'af', 'af-section-body', 'af-table-scroll', 'af-track'],
]
const sheets = ['theme', 'depth', 'table-default', 'travelled', 'job-requirements', 'job-requirement-form',
  'todo-sheet', 'import-candidates', 'application-form', 'application-form-fill', 'application-form-tabs']

function fixture([label, page, panel, wrapper, table, width = '']) {
  return `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="/styles.css">
    <style>* { box-sizing: border-box } body { margin: 0 }</style>
    <main class="workspace ${page}"><section class="${panel}"><div class="${wrapper}" tabindex="0">
      <table class="${table}" aria-label="${label}" style="${width}">
        ${table === 'td-grid' ? '<colgroup><col class="td-c-no"><col><col class="td-c-do"></colgroup>' : ''}
        <thead><tr><th>S.No</th><th>Name</th><th>Action</th></tr></thead>
        <tbody><tr><td data-label="S.No">1</td><td data-label="Name">Sample</td><td data-label="Action"><button>Open</button></td></tr></tbody>
      </table></div></section></main>`
}

function inspect(frame) {
  const doc = frame.contentDocument
  const table = doc.querySelector('table')
  const scroll = table.parentElement
  const headings = table.tHead.rows[0]
  const row = table.tBodies[0].rows[0]
  const display = el => frame.contentWindow.getComputedStyle(el).display
  if (display(table) !== 'table' || display(row) !== 'table-row' || !headings.offsetHeight) return 'hidden headings or stacked rows'
  if (![...row.cells].every((cell, index) => display(cell) === 'table-cell'
    && cell.dataset.label === headings.cells[index].textContent
    && Math.abs(cell.getBoundingClientRect().left - headings.cells[index].getBoundingClientRect().left) < 1)) return 'misaligned columns'
  if (doc.documentElement.scrollWidth > doc.documentElement.clientWidth) return 'page overflows'
  scroll.scrollLeft = scroll.scrollWidth
  if (!scroll.scrollLeft) return 'table cannot scroll'
  const button = row.querySelector('button')
  const rect = button.getBoundingClientRect()
  if (doc.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) !== button) return 'action unreachable'
}

test('mobile work tables keep their headers, scroll horizontally and expose the last column', { skip: !process.env.CHROME_BIN }, async () => {
  const css = (await Promise.all(sheets.map(name => readFile(new URL(`../src/styles/${name}.css`, import.meta.url), 'utf8')))).join('\n')
  const frames = cases.flatMap(([name], index) => [320, 390].map(width =>
    `<iframe title="${name} at ${width}px" src="/case/${index}" width="${width}" height="250"></iframe>`)).join('')
  const runner = `<!doctype html><body>${frames}<output></output><script>
    window.onload = () => {
      const inspect = ${inspect}
      const failures = []
      for (const frame of document.querySelectorAll('iframe')) {
        const reason = inspect(frame)
        if (reason) failures.push(frame.title + ': ' + reason)
      }
      document.querySelector('output').textContent = failures.join(', ') || 'passed'
    }
    </script>`
  const server = createServer((req, res) => {
    if (req.url === '/styles.css') { res.setHeader('Content-Type', 'text/css'); res.end(css); return }
    res.setHeader('Content-Type', 'text/html; charset=utf-8')
    const index = /^\/case\/(\d+)$/.exec(req.url)?.[1]
    if (index !== undefined && cases[index]) res.end(fixture(cases[index]))
    else if (req.url === '/') res.end(runner)
    else res.writeHead(404).end()
  })
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  try {
    const { stdout } = await promisify(execFile)(process.env.CHROME_BIN, [
      '--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run', '--dump-dom',
      `http://127.0.0.1:${server.address().port}/`,
    ], { windowsHide: true })
    assert.equal(stdout.match(/<output>([^<]*)<\/output>/)?.[1], 'passed')
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})
