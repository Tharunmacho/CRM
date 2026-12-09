import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

// Render the actual AssignmentBar and Select together: a missing selected option
// previously made the visible trigger display the first eligible recruiter.
const root = fileURLToPath(new URL('../', import.meta.url))
const bundle = await build({
  stdin: { contents: `
    export { AssignmentBar } from './components/assignment-bar'
    export { CandidateJobTitleField } from './components/candidate-job-title-field'
    export { normalizeForm } from './form-model'
  `, resolveDir: path.join(root, 'src/features/application-form') },
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  alias: { '@': path.join(root, 'src') },
  external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react'],
  loader: { '.css': 'empty' }, logLevel: 'silent',
})
const compiled = { exports: {} }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports)
const { AssignmentBar, CandidateJobTitleField, normalizeForm } = compiled.exports
const options = [{ id: 'manager', name: 'Manager', role: 'manager' }]
function render(recruiter, recruiters = options) {
  return renderToStaticMarkup(React.createElement(AssignmentBar, {
    assignment: { client: null, job: null, source: { key: 'other', label: 'Other' }, agency: null, recruiter,
      can: { job: false, source: false, agency: false, recruiter: true }, options: { clients: [], agencies: [], recruiters } },
    saving: {}, errors: {}, onChange: () => { throw new Error('Rendering must not reassign a candidate') },
  }))
}
const triggerText = html => html.match(/<button[^>]*aria-label="Recruiter"[^>]*>([\s\S]*?)<\/button>/)?.[1].replace(/<[^>]+>/g, '')

test('saved owner absent from eligible recruiters remains visible as a disabled current option', () => {
  const html = render({ id: 'admin', name: 'Administrator' })
  assert.equal(triggerText(html), 'Administrator')
  assert.match(html, /<option value="admin" disabled="" selected="">Administrator<\/option>/)
  assert.match(html, /<option value="manager">Manager \(MD\)<\/option>/)
})

test('eligible saved recruiter keeps its normal option without a duplicate disabled fallback', () => {
  const html = render({ id: 'manager', name: 'Manager' })
  assert.equal(triggerText(html), 'Manager (MD)')
  assert.equal((html.match(/<option value="manager"/g) ?? []).length, 1)
  assert.match(html, /<option value="manager" selected="">Manager \(MD\)<\/option>/)
})

test('unassigned candidate remains explicitly unassigned while valid choices stay available', () => {
  const html = render(null)
  assert.equal(triggerText(html), 'Not assigned')
  assert.match(html, /<option value="" selected="">Not assigned<\/option>/)
  assert.match(html, /<option value="manager">Manager \(MD\)<\/option>/)
})

function overview(source, { sourceDetail, mapped = false, applications = [], canEdit = true, jobTitle = 'Welder', jobTitleSource = 'resume' } = {}) {
  const form = normalizeForm({
    candidate: { id: 'candidate', canEdit },
    recruitment: { sourceDetail },
    screening: { jobTitle, jobTitleSource, jobPreference: ['Driver'] },
    applications,
    application: mapped ? { id: 'placement', orderId: 'order', currentStage: 2 } : null,
    assignment: {
      source: { key: source }, can: { job: canEdit },
      client: mapped ? { id: 'client', name: 'Acme' } : null,
      job: mapped ? { orderId: 'order', title: 'Foreman' } : null,
      options: { clients: [], agencies: [], recruiters: [] },
    },
  })
  return renderToStaticMarkup(React.createElement(AssignmentBar, {
    assignment: form.assignment, sourceDetail: form.candidate.sourceDetail, applications: form.applications, activeApplicationId: form.application?.id ?? form.applications[0]?.id,
    pickersLocked: mapped, saving: {}, errors: {}, onChange: assert.fail,
    jobTitleControl: React.createElement(CandidateJobTitleField, { candidate: form.candidate, onSave: assert.fail }),
  }))
}

test('unplaced Email and WhatsApp show one optional Client label and an independent editable résumé job title', () => {
  for (const [source, sourceDetail] of [['email'], ['whatsapp'], ['other', 'email_message:123'], ['other', 'whatsapp_message:123']]) {
    const html = overview(source, { sourceDetail })
    assert.equal((html.match(/<label for="af-assign-client">Client \(optional\)<\/label>/g) ?? []).length, 1)
    assert.match(html, /<button[^>]+aria-label="Client \(optional\)"/)
    assert.match(html, /<input[^>]+id="af-candidate-job-title"[^>]+value="Welder"/)
    assert.match(html, /Worked out from the resume/)
    assert.match(html, /Choose a client first/)
  }
})

test('the optional label is scoped to unplaced intake, and the mapped Job stays separate from the staff title', () => {
  for (const source of ['referral', 'walk_in', 'other']) {
    const html = overview(source)
    assert.match(html, /<label for="af-assign-client">Client<\/label>/)
    assert.doesNotMatch(html, /Client \(optional\)/)
  }
  const closed = { id: 'previous', orderId: 'old', status: 'closed' }
  assert.match(overview('email', { applications: [closed] }), /Client \(optional\)/)
  for (const status of ['active', 'deployed']) {
    const applications = [closed, { id: 'current', orderId: 'new', status }]
    assert.doesNotMatch(overview('email', { applications }), /Client \(optional\)/)
  }
  const html = overview('email', { mapped: true, jobTitle: 'Steel Fixer', jobTitleSource: 'manual' })
  assert.doesNotMatch(html, /Client \(optional\)/)
  assert.match(html, /value="Steel Fixer"/)
  assert.match(html, /Set by staff/)
  assert.match(html, /Use automatic/)
  assert.match(html, /id="af-assign-job"[^>]*>[\s\S]*?Foreman<\/span>/)
})

test('read-only Overview shows stored or missing candidate title even when a preferred and mapped job exist', () => {
  const html = overview('whatsapp', { canEdit: false, mapped: true, jobTitle: '', jobTitleSource: '' })
  assert.match(html, /id="af-candidate-job-title">Review job title<\/p>/)
  assert.doesNotMatch(html, /<input[^>]+id="af-candidate-job-title"|Use automatic|Driver/)
  assert.match(overview('email', { canEdit: false }), /id="af-candidate-job-title">Welder<\/p>/)
})
