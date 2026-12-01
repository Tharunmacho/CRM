import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import ts from 'typescript'

const read = (path) => readFile(new URL('../src/' + path, import.meta.url), 'utf8')
const moduleUrl = (source) => {
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
}

test('the DOC of the application form is typed as dd/mm/yyyy (number keypad on a phone), not only picked from a calendar', async () => {
  const source = await read('features/application-form/components/commencement-field.tsx')
  assert.match(source, /type="text" inputMode="numeric"/)
  assert.match(source, /placeholder="dd\/mm\/yyyy"/)
  assert.doesNotMatch(source, /DatePicker/, 'a pick-only calendar cannot be typed into on a phone')
  assert.match(source, /textToIso\(/)
  assert.match(source, /Type the date as dd\/mm\/yyyy/)
})

test('the typed DOC reads the same dates as the Tasks DOC box', async () => {
  const { isoToText, textToIso, shapeDateText } = await import(moduleUrl(await read('features/job-requirements/job-requirements-model.ts')))
  assert.equal(shapeDateText('01122026'), '01/12/2026')
  assert.equal(textToIso('01/12/2026'), '2026-12-01')
  assert.equal(textToIso('31/02/2026'), null)
  assert.equal(isoToText('2026-12-01'), '01/12/2026')
})
