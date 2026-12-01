import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(path) {
  const source = await readFile(new URL(path, import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
}
const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')

const ids = await load('../src/features/candidates/candidate-ids.ts')
const traveller = { travellerId: 'CI 94' }

test('there is no candidate ID helper any more: no Data Bank ID, no CRM reference, nothing generated to show', () => {
  for (const gone of ['primaryId', 'careIdOf', 'paperIdLine', 'secondaryId', 'matchesIdText']) assert.equal(ids[gone], undefined, gone)
  // the two shims only keep a not-yet-updated caller compiling: they show nothing
  assert.equal(ids.idLine({ careId: 'CI-078', ref: 'CND-01092' }), '')
  assert.equal(ids.idSearchText({ careId: 'CI-078', ref: 'CND-01092' }), '')
})

test('missing candidates and fields do not throw', () => {
  for (const empty of [null, undefined, {}]) {
    assert.equal(ids.travellerIdOf(empty), '')
    assert.equal(ids.matchesTravellerText(empty, 'ci 1'), false)
  }
})

test('the Traveller ID is read as sent, and is empty for a candidate who has not travelled', () => {
  assert.equal(ids.travellerIdOf(traveller), 'CI 94')
  for (const travellerId of [undefined, null, '', '  ']) assert.equal(ids.travellerIdOf({ travellerId }), '')
})

test('search finds a traveller by the Traveller ID, in any case, and by no other generated ID', () => {
  for (const text of ['ci 94', 'CI 9', 'ci94', 'ci 94']) assert.equal(ids.matchesTravellerText(traveller, text), true, text)
  assert.equal(ids.matchesTravellerText(traveller, 'CI 95'), false)
  assert.equal(ids.matchesTravellerText(traveller, ''), false)
  assert.equal(ids.matchesTravellerText({ careId: 'CI-078', ref: 'CND-01092' }, 'ci-078'), false)
  assert.equal(ids.matchesTravellerText({ travellerId: null }, 'ci 1'), false)
  // the stored numbers are zero-padded, a typed number is not
  assert.equal(ids.matchesTravellerText({ travellerId: 'CI 07' }, 'ci 7'), true)
  assert.equal(ids.matchesTravellerText({ travellerId: 'CI 07' }, 'ci7'), true)
  assert.equal(ids.matchesTravellerText({ travellerId: 'CI 07' }, 'ci 8'), false)
  assert.equal(ids.matchesTravellerText({ travellerId: 'CI 07' }, 'ci 00'), false)
})

test('the traveller number is CI, a space and at least two digits, growing wider after 99', () => {
  assert.deepEqual([1, 2, 9, 10, 99, 100, 101, 1234].map(ids.formatTravellerId), ['CI 01', 'CI 02', 'CI 09', 'CI 10', 'CI 99', 'CI 100', 'CI 101', 'CI 1234'])
  for (const bad of [0, -1, 1.5, Number.NaN]) assert.throws(() => ids.formatTravellerId(bad), RangeError)
  for (const serial of [1, 9, 10, 99, 100, 101, 5000]) assert.equal(ids.travellerSerialOf(ids.formatTravellerId(serial)), serial)
  for (const bad of ['CI-T-001', 'CI 1', 'CI 00', 'CI 001', 'ci 01', 'CI  01', 'CI 01 ', '', null, undefined, 7]) assert.equal(ids.travellerSerialOf(bad), null, String(bad))
})

test('no screen shows a Data Bank ID or a CRM reference; only the Travelled screen shows the Traveller ID', async () => {
  const cell = await read('../src/features/candidates/components/data-bank-columns.tsx')
  assert.doesNotMatch(cell, /careId|careIdOf|idLine|cid-main|candidate\.ref/)

  const profile = await read('../src/screens/candidates/candidate-profile.tsx')
  assert.doesNotMatch(profile, /primaryId|careId|TravellerIdChip|CRM reference/)

  const form = await read('../src/screens/candidates/application-form.tsx')
  assert.doesNotMatch(form, /careIdOf|primaryId|TravellerIdChip|travellerId|af-bar-id/)
  const letterhead = await read('../src/features/application-form/components/letterhead.tsx')
  assert.doesNotMatch(letterhead, /paperIdLine|readableReference|candidate-ids/)

  const travelled = await read('../src/screens/travelled/travelled.tsx')
  assert.doesNotMatch(travelled, /TravellerIdChip/, 'the table draws the number itself, not the wide chip')
  assert.doesNotMatch(travelled, /primaryId|careIdOf|secondaryId|careId/)
  assert.match(travelled, /row\.travellerId/)

  const palette = await read('../src/app/layout/command-search.tsx')
  assert.doesNotMatch(palette, /idSearchText|idLine/)

  const stage = await read('../src/features/workflow/components/stage-modal-body.tsx')
  assert.doesNotMatch(stage, /label="Reference"|label="Traveller ID"/)
})

test('the API types carry no candidate ID except the Traveller number of the Travelled rows', async () => {
  assert.doesNotMatch(await read('../src/shared/model/types.ts').then((text) => text.slice(text.indexOf('export interface Candidate {'), text.indexOf('export interface Candidate {') + 400)), /careId|travellerId|ref/)
  assert.doesNotMatch(await read('../src/features/application-form/types.ts'), /careId|travellerId/)
  assert.doesNotMatch(await read('../src/features/application-form/form-model.ts'), /careId|travellerId/)
  assert.match(await read('../src/features/travelled/travelled-model.ts'), /travellerId\?: string \| null/)
  assert.doesNotMatch(await read('../src/features/travelled/travelled-model.ts'), /careId/)
})

test('the ID styles let a long ID shrink instead of overflowing a 360px screen', async () => {
  const css = await read('../src/styles/candidate-ids.css')
  assert.match(css, /\.cid-chip \{[^}]*max-width: 100%/)
  assert.match(css, /\.cid-chip > b \{[^}]*text-overflow: ellipsis/)
  assert.match(await read('../src/styles/application-form.css'), /\.af-bar-nameline \{ flex-wrap: wrap; \}/)
})
