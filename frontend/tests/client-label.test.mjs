import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(relative) {
  const source = await readFile(new URL(relative, import.meta.url), 'utf8')
  const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
  return import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
}

const { clientOptionLabel, assignmentClientLabel, companiesSummary, clientLabelWithCompanies } = await load('../src/features/clients/client-label.ts')

test('the client name comes first, the contact person after it', () => {
  assert.equal(clientOptionLabel({ company: 'Gulf Builders LLC', contact: 'Khalid Rahman' }), 'Gulf Builders LLC · Khalid Rahman')
})

test('a name alone or a contact alone is shown without a separator', () => {
  assert.equal(clientOptionLabel({ company: 'Gulf Builders LLC' }), 'Gulf Builders LLC')
  assert.equal(clientOptionLabel({ company: 'Gulf Builders LLC', contact: '' }), 'Gulf Builders LLC')
  assert.equal(clientOptionLabel({ contact: 'Khalid Rahman' }), 'Khalid Rahman')
  assert.equal(clientOptionLabel({ company: null, contact: 'Khalid Rahman' }), 'Khalid Rahman')
})

test('whitespace is trimmed and collapsed, and a blank part counts as missing', () => {
  assert.equal(clientOptionLabel({ company: '  Gulf   Builders ', contact: ' Khalid\tRahman ' }), 'Gulf Builders · Khalid Rahman')
  assert.equal(clientOptionLabel({ company: '   ', contact: 'Khalid' }), 'Khalid')
  assert.equal(clientOptionLabel({ company: 'Gulf Builders', contact: '  \n ' }), 'Gulf Builders')
})

test('nothing known gives an empty text, never "undefined" or a dangling separator', () => {
  for (const value of [undefined, null, {}, { company: '', contact: '' }, { company: null, contact: undefined }]) {
    const text = clientOptionLabel(value)
    assert.equal(text, '')
    assert.ok(!/undefined|null|·/.test(text))
  }
})

test('the same text in both places is shown once', () => {
  assert.equal(clientOptionLabel({ company: 'Doha Projects', contact: 'doha projects' }), 'Doha Projects')
})

test('two clients with the same name stay distinguishable by their contacts', () => {
  const a = clientOptionLabel({ company: 'Gulf Builders', contact: 'Khalid Rahman' })
  const b = clientOptionLabel({ company: 'Gulf Builders', contact: 'Anita Rao' })
  assert.notEqual(a, b)
  assert.ok(a.startsWith('Gulf Builders') && b.startsWith('Gulf Builders'))
})

test('the assignment block maps name to the contact and companyName to the client name', () => {
  assert.equal(assignmentClientLabel({ name: 'Al Noor Staffing', companyName: 'Gulf Builders LLC' }), 'Gulf Builders LLC · Al Noor Staffing')
  assert.equal(assignmentClientLabel({ name: 'Doha Projects', companyName: 'Doha Projects' }), 'Doha Projects')
  assert.equal(assignmentClientLabel({ name: 'Al Noor Staffing', companyName: '' }), 'Al Noor Staffing')
  assert.equal(assignmentClientLabel(null), '')
})

test('a client with several companies shows the first with a count, then the contact', () => {
  assert.equal(companiesSummary([]), '')
  assert.equal(companiesSummary(['Gulf Builders']), 'Gulf Builders')
  assert.equal(companiesSummary(['Gulf Builders', ' ', 'Gulf Steel']), 'Gulf Builders +1')
  const companies = [{ clientId: 'c1', name: 'Gulf Builders' }, { clientId: 'c1', name: 'Gulf Steel' }, { clientId: 'c2', name: 'Doha Projects' }]
  assert.equal(clientLabelWithCompanies({ id: 'c1', name: 'Khalid' }, companies), 'Gulf Builders +1 · Khalid')
  assert.equal(clientLabelWithCompanies({ id: 'c2', name: 'Anita' }, companies), 'Doha Projects · Anita')
  assert.equal(clientLabelWithCompanies({ id: 'c3', name: 'Zed' }, companies), 'Zed')
})
