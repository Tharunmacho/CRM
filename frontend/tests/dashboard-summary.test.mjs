import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

const source = await readFile(new URL('../src/features/dashboard/summary.ts', import.meta.url), 'utf8')
const { outputText } = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } })
const { mappedApplications, inView } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)

test('Dashboard and Candidates share the same placements for each viewer', () => {
  const active = { candidateId: 'a', status: 'active' }
  const old = { candidateId: 'a', status: 'closed' }
  const closedOnly = { candidateId: 'b', status: 'closed' }
  const applications = [active, old, closedOnly, { candidateId: 'z', status: 'active' }]
  const visible = mappedApplications(['a', 'b', 'c'], applications)
  assert.deepEqual(visible, [active, old, closedOnly])
  assert.deepEqual(visible.filter(row => row.status === 'active'), [active])
  assert.deepEqual(mappedApplications([], applications), [])
})

test('supervisors see everyone or the chosen recruiter, staff only their own', () => {
  const rows = [{ id: 1, ownerId: 'u1' }, { id: 2, ownerId: 'u2' }, { id: 3, ownerId: null }]
  assert.equal(inView(rows, { id: 'u1', isTeam: true }).length, 3)
  assert.deepEqual(inView(rows, { id: 'u1', isTeam: true }, 'u2').map(r => r.id), [2])
  assert.deepEqual(inView(rows, { id: 'u1', isTeam: false }, 'u2').map(r => r.id), [1])
})
