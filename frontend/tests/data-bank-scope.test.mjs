import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import ts from 'typescript'

async function load(path) {
  const source = await readFile(new URL(path, import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
}
const scope = await load('../src/features/candidates/data-bank-scope.ts')

test('only staff open on their own new candidates, and only when the link names no recruiter or pool', () => {
  assert.equal(scope.startsOnMyNew('staff', null, null), true)
  assert.equal(scope.startsOnMyNew('staff', '', ''), true)
  assert.equal(scope.startsOnMyNew('staff', 'u2', null), false)
  assert.equal(scope.startsOnMyNew('staff', null, 'unassigned'), false)
  assert.equal(scope.startsOnMyNew('admin', null, null), false)
  assert.equal(scope.startsOnMyNew('manager', null, null), false)
  assert.equal(scope.startsOnMyNew(undefined, null, null), false)
})

test('dashboard links and pool changes retain recruiter scope, and staff can return to My new', () => {
  const before = new URLSearchParams('staff=a&pool=declined&from=dashboard')
  const selected = scope.bankScopeParams(before, 'a', 'rejected')
  assert.equal(selected.toString(), 'staff=a&pool=rejected&from=dashboard')
  assert.equal(before.get('pool'), 'declined')
  const all = scope.bankScopeParams(selected, '', 'all')
  assert.equal(scope.startsOnMyNew('staff', all.get('staff'), all.get('pool')), false)
  const mine = scope.bankScopeParams(all, '', null)
  assert.equal(scope.startsOnMyNew('staff', mine.get('staff'), mine.get('pool')), true)
  assert.equal(mine.toString(), 'from=dashboard')
})

test('an email tile link opens its Data Bank source and dates and clears only the link filters', () => {
  const path = new URLSearchParams('staff=a&pool=all&source=email&added_from=2026-01-01&added_to=2026-12-09')
  assert.deepEqual(scope.bankFiltersFromLink(path), { source: 'Email', added_from: '2026-01-01', added_to: '2026-12-09' })
  assert.deepEqual(scope.bankFiltersFromLink(new URLSearchParams('source=other&added_to=2026-02-30')), {})
  assert.equal(scope.withoutBankLinkFilters(path).toString(), 'staff=a&pool=all')
})

test('the count line describes new candidates or the current bank scope', () => {
  assert.equal(scope.countLine(false, 20, 140), 'Showing 20 of 140 candidates')
  assert.equal(scope.countLine(true, 1, 140), 'Showing 1 new candidate assigned to you')
  assert.equal(scope.countLine(true, 3, 140), 'Showing 3 new candidates assigned to you')
  assert.equal(scope.ALL_CANDIDATES_LABEL, 'All my candidates')
  assert.equal(scope.SHOW_ALL_LABEL, 'Show all my candidates')
})
