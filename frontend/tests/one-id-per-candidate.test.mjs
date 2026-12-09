import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// No generated candidate ID is shown anywhere. The Traveller number (CI 01 .. CI N) is shown on the Travelled screen only.
const root = fileURLToPath(new URL('../', import.meta.url))
const bundle = await build({
  stdin: { contents: `
    export { CandidateCell } from './src/features/candidates/components/data-bank-columns'
    export { TravellerIdChip } from './src/features/candidates/components/candidate-id-chip'
  `, resolveDir: root, loader: 'tsx' },
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  alias: { '@': path.join(root, 'src') },
  external: ['react', 'react-dom', 'react/jsx-runtime', 'react-router-dom', 'lucide-react'],
  loader: { '.css': 'empty' }, logLevel: 'silent',
})
const compiled = { exports: {} }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports)
const { CandidateCell, TravellerIdChip } = compiled.exports
const render = (type, props) => renderToStaticMarkup(React.createElement(type, props))
const read = (file) => readFile(new URL(file, import.meta.url), 'utf8')

const person = { id: 'c1', name: 'Asha Rao', ref: 'CND-01096', careId: 'CI-078', travellerId: 'CI 94', dob: '1990-01-05', phone: '+910000000001', passportNo: 'P1234567' }

test('the Data Bank row shows the name and passport while keeping retired IDs and date of birth out', () => {
  const html = render(CandidateCell, { candidate: person })
  assert.match(html, /<strong[^>]*>Asha Rao<\/strong>[\s\S]*?<small[^>]*>P1234567<\/small>/)
  assert.doesNotMatch(html, /05 Jan 1990/)
  assert.doesNotMatch(html, /CND-|CI-078|CI 94|Traveller|cid-main/)
})

test('the passport subline follows the saved passport and stays empty if it is missing', () => {
  const withoutPassport = render(CandidateCell, { candidate: { ...person, passportNo: null } })
  assert.doesNotMatch(withoutPassport, /<small class="dbt-sub ident"|05 Jan 1990/)

  const corrected = render(CandidateCell, { candidate: { ...person, passportNo: 'P7654321' } })
  assert.match(corrected, /<small class="dbt-sub ident">P7654321<\/small>/)
  assert.doesNotMatch(corrected, /P1234567/)
})

test('an old row that still carries the retired IDs does not show them either', () => {
  const html = render(CandidateCell, { candidate: { ...person, careId: null } })
  assert.doesNotMatch(html, /CND-01096|CI-078|CI 94/)
})

test('the Tasks rows carry the candidate name only, no ID', async () => {
  const table = await read('../src/screens/tasks/daily-table.tsx')
  assert.doesNotMatch(table, /CandidateIds|primaryId|candidateCareId|candidateRef/)
  const follow = await read('../src/screens/tasks/follow-up-table.tsx')
  assert.doesNotMatch(follow, /CandidateIds|primaryId/)
})

test('the Travelled row shows the passport number and, below it, the Traveller number', async () => {
  const chip = render(TravellerIdChip, { candidate: person })
  assert.match(chip, /CI 94/)
  assert.doesNotMatch(chip, /CI-078|CND-/)
  assert.equal(render(TravellerIdChip, { candidate: { ...person, travellerId: null } }), '')

  const source = await read('../src/screens/travelled/travelled.tsx')
  const row = source.slice(source.indexOf('function TravelTable'))
  assert.doesNotMatch(row, /TravellerIdChip/)   // the table draws the small number itself, not the wide labelled chip
  assert.match(row, /\{row\.travellerId && <span className="tv-traveller tnum"[^>]*>\{row\.travellerId\}<\/span>\}/)
  assert.doesNotMatch(row, /row\.airline|row\.pnr|PNR |Flight/)   // and no flight
  assert.doesNotMatch(row, /primaryId|careIdOf|row\.careId|row\.ref\b|Care India ID/)
})

test('the profile and the application form header carry no ID', async () => {
  const profile = await read('../src/screens/candidates/candidate-profile.tsx')
  assert.doesNotMatch(profile, /primaryId|secondaryId|TravellerIdChip|cid-ref|cid-main/)
  const form = await read('../src/screens/candidates/application-form.tsx')
  assert.match(form, /candidateSubtitle\(form\?\.assignment\)/)
  assert.doesNotMatch(form, /careIdOf|primaryId|TravellerIdChip|travellerId/)
})
