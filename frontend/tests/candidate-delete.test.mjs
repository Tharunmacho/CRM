import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'
import { withRoleLabels } from './fixtures/role-labels-url.mjs'

async function load(path) {
  const source = await readFile(new URL(path, import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  return import(`data:text/javascript;base64,${Buffer.from(withRoleLabels(js)).toString('base64')}`)
}

const { canDeleteCandidate, deleteCandidateBlocker } = await load('../src/features/candidates/profile-actions.ts')

test('an admin or MD is offered Delete candidate for anyone, a recruiter only for a Data Bank candidate', () => {
  for (const role of ['admin', 'manager', 'md']) {
    assert.equal(canDeleteCandidate(role), true)
    assert.equal(canDeleteCandidate(role, false), true)
  }
  assert.equal(canDeleteCandidate('staff', true), true)
  assert.equal(canDeleteCandidate('staff', false), false)
  assert.equal(canDeleteCandidate('staff'), false)
  for (const role of ['', undefined]) assert.equal(canDeleteCandidate(role, true), false)
})

test('a recruiter is never offered the withdraw-and-delete override: on an order or travelled is a plain refusal', () => {
  const recruiter = { adminLevel: false }
  assert.equal(deleteCandidateBlocker([], recruiter), null)
  assert.equal(deleteCandidateBlocker([{ status: 'closed', orderLabel: 'Welder · Al Noor' }], recruiter), null)
  for (const status of ['active', 'deployed']) {
    const blocked = deleteCandidateBlocker([{ status, orderLabel: 'Fitter · Doha Projects' }], recruiter)
    assert.equal(blocked.canWithdraw, false)
    assert.deepEqual(blocked.orderLabels, [])
    assert.match(blocked.message, /only an Admin or MD can delete them/)
  }
})

test('a candidate on an order can be deleted only after the admin confirms removing them from it', () => {
  assert.equal(deleteCandidateBlocker([]), null)
  assert.equal(deleteCandidateBlocker([{ status: 'closed', orderLabel: 'Welder · Al Noor' }]), null)
  assert.deepEqual(deleteCandidateBlocker([{ status: 'closed' }, { status: 'active', orderLabel: 'Fitter · Doha Projects' }]),
    { message: 'This candidate is still on Fitter · Doha Projects.', canWithdraw: true, orderLabels: ['Fitter · Doha Projects'] })
  assert.deepEqual(deleteCandidateBlocker([{ status: 'active', orderLabel: 'Fitter · Doha Projects' }, { status: 'active', orderLabel: 'Cook · Gulf Builders' }, { status: 'active', orderLabel: 'Fitter · Doha Projects' }]),
    { message: 'This candidate is still on Fitter · Doha Projects, Cook · Gulf Builders.', canWithdraw: true, orderLabels: ['Fitter · Doha Projects', 'Cook · Gulf Builders'] })
  assert.deepEqual(deleteCandidateBlocker([{ status: 'active' }]),
    { message: 'This candidate is still on an order.', canWithdraw: true, orderLabels: [] })
})

test('a deployed candidate is blocked with a plain message and no override, even if also on an active order', () => {
  const deployed = deleteCandidateBlocker([{ status: 'deployed', orderLabel: 'Rigger · Doha Projects' }])
  assert.match(deployed.message, /deployed through Rigger · Doha Projects, and a deployed placement is kept on record/)
  assert.equal(deployed.canWithdraw, false)
  assert.match(deleteCandidateBlocker([{ status: 'deployed' }]).message, /^This candidate was deployed, and/)
  const both = deleteCandidateBlocker([{ status: 'active', orderLabel: 'Cook · Gulf Builders' }, { status: 'deployed', orderLabel: 'Rigger · Doha Projects' }])
  assert.equal(both.canWithdraw, false)
  assert.match(both.message, /deployed through Rigger · Doha Projects/)
})
