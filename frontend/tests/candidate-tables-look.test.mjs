import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const read = (relative) => readFile(new URL(`../src/${relative}`, import.meta.url), 'utf8')

test('Travelled is a fit table with the Tasks look: light column lines, a framed horizontal scroller on narrow screens', async () => {
  const css = await read('styles/travelled.css')
  assert.match(css, /\.tv-table-wrap \{ position: relative; overflow: clip;/, 'the page handles vertical scrolling on wide screens')
  assert.match(css, /\.tv-table \{ width: 100%; min-width: 0; table-layout: auto;/, 'the columns size to their content (longest word + padding), not to fixed shares')
  assert.match(css, /\.tv-table-wrap \{ overflow-x: auto; \}/)
  assert.doesNotMatch(css, /\.tv-table tr \{[^}]*display: (grid|block)/)
  // words wrap at spaces; only a run of letters longer than its column is broken (the one scoped rule below), so it stays inside its cell
  assert.equal([...css.matchAll(/overflow-wrap: anywhere/g)].length, 1)
  assert.match(css, /\.tv-table tbody td \{ overflow-wrap: anywhere; \}/)
  assert.match(css, /border-radius: var\(--table-frame-radius, 6px\)/)
  assert.doesNotMatch(css, /\.tv-c-[a-z]+ \{ width: \d+%; \}/, 'no per-column percentage widths')
})

test('the candidate tables (Lead sheet, Campaigns, Uploads, Data Bank, Matched) have no card view: too narrow, they scroll sideways in their frame', async () => {
  const css = await read('styles/candidate-tables.css')
  assert.match(css, /There are no cards: a table narrower than its columns scrolls sideways inside its frame, with the same look\./)
  for (const file of ['candidate-tables.css', 'data-bank-v2.css', 'data-bank-table.css', 'leads.css', 'leads-table.css', 'lead-extras.css', 'lead-upload-delete.css']) {
    assert.doesNotMatch(await read(`styles/${file}`), /\.db-mini|\.db-grid\b|\.ld-card|\.lc-card|\.ld-upload-cards/, file)
  }
  // a fit table whose required columns do not fit keeps their least widths and scrolls (DbTable overflow) instead of squeezing a word
  assert.match(await read('styles/db-fit.css'), /\.db-scroll:has\(> \.db-tbl\.is-fit\.is-overflow\) \{ overflow-x: auto; \}/)
  for (const screen of ['screens/candidates/data-bank.tsx', 'screens/workflow/mapped-candidates.tsx', 'screens/leads/leads.tsx', 'features/leads/components/campaigns-tab.tsx', 'features/leads/components/import-history.tsx']) {
    const source = await read(screen)
    assert.match(source, /overflow=\{!fit\.fits\}/, screen)
    assert.doesNotMatch(source, /ViewToggle|readView|\b(?:DataBankCards|LeadCards|CampaignCard)\b|className="[^"]*-cards\b|TABLE_MIN_WIDTH/, screen)
  }
})

test('the Lead sheet and the Data Bank never squeeze a column: the least width is stated per column', async () => {
  const bank = await read('features/candidates/components/data-bank-columns.tsx')
  assert.match(bank, /BANK_COLUMN_LEAST/)
  const fit = await read('features/candidates/components/column-fit.ts')
  assert.match(fit, /export const COMPACT_RATIO = 1/)
})
