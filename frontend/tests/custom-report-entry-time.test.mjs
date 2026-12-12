import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

const source = await readFile(new URL('../src/features/reports/custom-report-model.ts', import.meta.url), 'utf8')
const model = await import(`data:text/javascript;base64,${Buffer.from(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText).toString('base64')}`)

test('an instant shows in the date-and-time inputs as the agency wall time', () => {
  assert.equal(model.zonedInputValue('2026-12-12T05:30:00Z', 'Asia/Kolkata'), '2026-12-12T11:00')
  assert.equal(model.zonedInputValue('2026-12-11T20:05:00Z', 'Asia/Kolkata'), '2026-12-12T01:35')
  assert.equal(model.zonedInputValue('2026-12-11T18:30:00Z', 'Asia/Kolkata'), '2026-12-12T00:00') // midnight is 00, not 24
  assert.equal(model.zonedInputValue('', 'Asia/Kolkata'), '')
  assert.equal(model.zonedInputValue('not a time', 'Asia/Kolkata'), '')
})

test('the wall time typed in the agency time zone becomes the right UTC instant', () => {
  assert.equal(model.isoFromZonedInput('2026-12-12T11:00', 'Asia/Kolkata'), '2026-12-12T05:30:00.000Z')
  assert.equal(model.isoFromZonedInput('2026-12-12T01:35', 'Asia/Kolkata'), '2026-12-11T20:05:00.000Z')
  assert.equal(model.isoFromZonedInput('2026-12-12T11:00', 'UTC'), '2026-12-12T11:00:00.000Z')
  // daylight saving: New York is UTC-4 in July and UTC-5 in December
  assert.equal(model.isoFromZonedInput('2026-07-01T09:00', 'America/New_York'), '2026-07-01T13:00:00.000Z')
  assert.equal(model.isoFromZonedInput('2026-12-01T09:00', 'America/New_York'), '2026-12-01T14:00:00.000Z')
  for (const iso of ['2026-12-12T05:30:00.000Z', '2026-03-08T07:15:00.000Z', '2026-11-01T05:45:00.000Z']) {
    for (const zone of ['Asia/Kolkata', 'America/New_York', 'Asia/Dubai']) {
      assert.equal(model.isoFromZonedInput(model.zonedInputValue(iso, zone), zone), iso, `${iso} in ${zone}`)
    }
  }
})

test('a broken or out-of-range date and time is refused (null)', () => {
  for (const value of ['', '2026-12-12', '2026-12-12T25:00', '2026-02-31T10:00', '1999-12-31T23:00', '2101-01-01T00:00', 'tomorrow']) {
    assert.equal(model.isoFromZonedInput(value, 'Asia/Kolkata'), null, value)
  }
})

test('a saved entry carries its Date & time; it falls back to when it was made', () => {
  const entry = { id: 'r1', cells: { a: 'x' }, status: 'pending', position: 0, createdAt: '2026-12-11T10:15:00Z', updatedAt: '2026-12-11T10:15:00Z' }
  assert.equal(model.entryTime(model.entryLine(entry)), '2026-12-11T10:15:00Z')
  const moved = model.entryLine({ ...entry, entryAt: '2026-12-01T04:00:00Z' })
  assert.equal(model.entryTime(moved), '2026-12-01T04:00:00Z')
  assert.equal(moved.createdAt, '2026-12-11T10:15:00Z')
  assert.equal(model.entryTime({ createdAt: '2026-12-11T10:15:00Z' }), '2026-12-11T10:15:00Z') // a plain To Do line
})
