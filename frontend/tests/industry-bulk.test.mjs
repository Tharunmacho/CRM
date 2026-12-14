import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(path) {
  const source = await readFile(new URL(path, import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
}

const model = await load('../src/features/candidates/industry-bulk.ts')
const read = (path) => readFile(new URL(path, import.meta.url), 'utf8')

test('the choices are the active industry options in order; hidden ones are not offered', () => {
  const options = [
    { value: 'MEP', label: 'MEP', active: true },
    { value: 'Old', label: 'Old sector', active: false },
    { value: 'Healthcare', label: 'Healthcare & Nursing', active: true },
  ]
  assert.deepEqual(model.industryChoices(options), [['MEP', 'MEP'], ['Healthcare', 'Healthcare & Nursing']])
  assert.deepEqual(model.industryChoices(undefined), [])
})

test('"No industry" clears; ids are sent once each', () => {
  assert.deepEqual(model.industryRequest(['a', 'b', 'a'], 'MEP'), { candidateIds: ['a', 'b'], sector: 'MEP' })
  assert.deepEqual(model.industryRequest(['a'], model.NO_INDUSTRY), { candidateIds: ['a'], sector: null })
})

test('the result says how many were updated and why any were left alone', () => {
  assert.deepEqual(model.industryResultMessage({ updated: 3, sector: 'MEP', refused: [] }, 'MEP'), { text: '3 candidates set to “MEP”.', tone: 'ok' })
  assert.deepEqual(model.industryResultMessage({ updated: 1, sector: null, refused: [] }, null), { text: '1 candidate set to no industry.', tone: 'ok' })
  const partial = model.industryResultMessage({ updated: 2, sector: 'MEP', refused: [{ id: 'x', name: 'X', reason: 'This candidate is assigned to Ravi.' }] }, 'MEP')
  assert.equal(partial.tone, 'warn')
  assert.match(partial.text, /^2 candidates set to “MEP”\. 1 candidate left as they were: This candidate is assigned to Ravi\.$/)
  assert.equal(model.industryDialogTitle(1), 'Set industry')
  assert.equal(model.industryDialogTitle(4), 'Set industry for 4 candidates')
})

test('the Data Bank offers "Set industry" to every role: in the selection bar and in each row menu', async () => {
  const page = await read('../src/screens/candidates/data-bank.tsx')
  assert.match(page, /const selectable = true/)
  assert.match(page, /\{selected\.length > 0 && \(\s*<Button[^\n]*setSettingIndustry\(selected\.filter/)
  assert.match(page, /Set industry \{selected\.length\}/)
  assert.match(page, /<SetIndustryDialog candidateIds=\{settingIndustry\}/)
  const columns = await read('../src/features/candidates/components/data-bank-columns.tsx')
  assert.match(columns, /label: 'Set industry'/)
  const dialog = await read('../src/features/candidates/components/set-industry-dialog.tsx')
  assert.match(dialog, /api\.post<IndustryBulkResult>\('\/candidates\/industry-sector'/)
  assert.match(dialog, /No industry/)
})
