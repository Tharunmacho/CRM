import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

const source = await readFile(new URL('../src/features/reports/custom-reports-api.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source.replace("import { api } from '@/shared/api/client'", `
  export const calls = []
  const api = Object.fromEntries(['get', 'post', 'patch'].map(method => [method, (...args) => {
    calls.push([method, ...args])
    return Promise.resolve()
  }]))
`), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
const { calls, customReportsApi, entryPatch } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

test('lists, writes and filters custom reports with the API field names and zero-based pages', async () => {
  const signal = new AbortController().signal
  await customReportsApi.list('u/1', signal)
  await customReportsApi.create('Weekly work')
  await customReportsApi.update('p/1', { columns: [{ id: 'a', name: 'Notes' }] })
  await customReportsApi.rows('p/1', { q: '  A & B  ', status: 'pending', from: '2026-12-01', to: '2026-12-10' }, 0, 100, signal)
  await customReportsApi.addEntry('p/1', { cells: { a: 'New item' }, status: 'pending' })
  await customReportsApi.editEntry('p/1', 'r/1', { status: 'completed' })
  assert.deepEqual(calls, [
    ['get', '/custom-reports?owner=u%2F1', { fresh: true, signal }],
    ['post', '/custom-reports', { title: 'Weekly work' }],
    ['patch', '/custom-reports/p%2F1', { columns: [{ id: 'a', name: 'Notes' }] }],
    ['get', '/custom-reports/p%2F1/rows?page=0&pageSize=100&q=A+%26+B&status=pending&from=2026-12-01&to=2026-12-10', { fresh: true, signal }],
    ['post', '/custom-reports/p%2F1/rows', { cells: { a: 'New item' }, status: 'pending' }],
    ['patch', '/custom-reports/p%2F1/rows/r%2F1', { status: 'completed' }],
  ])
})

test('editing sends only changed fields and includes explicit cell clears', () => {
  const entry = { cells: { a: 'Keep', b: 'Clear', c: 'Old' }, status: 'pending' }
  assert.deepEqual(entryPatch(entry, { cells: { a: 'Keep', b: '', c: 'New', d: '' }, status: 'pending' }), { cells: { b: '', c: 'New' } })
  assert.deepEqual(entryPatch(entry, { cells: entry.cells, status: 'completed' }), { status: 'completed' })
  assert.deepEqual(entryPatch(entry, entry), {})
})
