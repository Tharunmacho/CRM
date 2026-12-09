import assert from 'node:assert/strict'
import { readFile, readdir } from 'node:fs/promises'
import test from 'node:test'

const src = (path) => readFile(new URL(`../src/${path}`, import.meta.url), 'utf8')

test('a candidate with no job can be declined or rejected from the Tasks row menu, without choosing a client or job', async () => {
  const table = await src('screens/tasks/task-table.tsx')
  assert.match(table, /!row\.applicationId && !closed && work \? \[/)
  assert.match(table, /label: 'Not interested \(declined\)'[^\n]*interested: 'no'/)
  assert.match(table, /label: 'Rejected \(not suitable\)'[^\n]*interested: 'rejected'/)
  assert.match(table, /<CallDialog open=\{!!calling\}[^\n]*initialInterested=\{calling\?\.interested \?\? ''\}/)
})

// The Data Bank holds the candidates with no job in progress and no flight: mapping takes a candidate out, and an ended job (unmapped,
// declined, rejected, moved off) puts them back. So "back in the Data Bank" is true now, and "stays in the Data Bank" never is.
const STAYS_IN_THE_BANK = /stays? in the Data Bank|remains? in the Data Bank|still in the Data Bank/

test('the call dialog offers Rejected, says no client or job is needed, and never says the candidate stays in the Data Bank', async () => {
  const dialog = await src('features/candidates/components/call-dialog.tsx')
  assert.match(dialog, /value: 'rejected', label: 'Rejected \(not suitable\)'/)
  assert.match(dialog, /No client or job is needed here/)
  for (const file of ['features/candidates/components/call-dialog.tsx', 'shared/state/crm-store.tsx', 'features/workflow/components/stage-modal-body.tsx', 'features/jobs/components/delete-job-dialog.tsx', 'shared/components/delete-dialog.tsx']) {
    assert.doesNotMatch(await src(file), STAYS_IN_THE_BANK, file)
  }
})

test('the form explains the stage rule and does not call a job swap an application that was rejected', async () => {
  assert.match(await src('features/application-form/process-stages.ts'), /Prescreening needs no client or job\./)
  const stages = await src('features/application-form/components/recruitment-stages.tsx')
  assert.match(stages, /'Removed from this job'/)
  assert.match(stages, /\['unmapped', 'changed_job'\]\.includes/)
})

test('the profile call outcome knows the Rejected answer', async () => {
  assert.match(await src('shared/model/types.ts'), /interested: 'yes' \| 'no' \| 'unreachable' \| 'rejected'/)
  assert.match(await src('features/candidates/activity.ts'), /'Initial call: rejected'/)
})

const sources = async (dir = new URL('../src/', import.meta.url)) => {
  const found = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const next = new URL(entry.name + (entry.isDirectory() ? '/' : ''), dir)
    if (entry.isDirectory()) found.push(...await sources(next))
    else if (/\.(ts|tsx)$/.test(entry.name)) found.push(next)
  }
  return found
}

test('no screen anywhere says a candidate "stays in the Data Bank": a mapped one has left it, an ended job puts them back', async () => {
  const offenders = []
  for (const file of await sources()) {
    if (STAYS_IN_THE_BANK.test(await readFile(file, 'utf8'))) offenders.push(file.pathname.split('/src/')[1])
  }
  assert.deepEqual(offenders, [], 'deleting a job or a client says the candidates are not deleted, never where they are listed')
})
