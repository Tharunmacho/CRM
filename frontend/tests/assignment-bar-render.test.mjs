import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { readFile } from 'node:fs/promises'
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
    export { JobTitleField } from '../candidates/components/job-title-field'
    export { normalizeForm } from './form-model'
  `, resolveDir: path.join(root, 'src/features/application-form') },
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  alias: { '@': path.join(root, 'src') },
  external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react'],
  loader: { '.css': 'empty' }, logLevel: 'silent',
})
const compiled = { exports: {} }
// Exercise the same controlled selects that render the visible triggers. Render dialog portals inline in Node.
const require = createRequire(import.meta.url)
const runtime = require('react/jsx-runtime')
const controls = new Map()
const capture = make => (type, props, key) => {
  if (props.id && props.onChange) controls.set(props.id, props.onChange)
  return make(type, props, key)
}
const dependencies = {
  'react/jsx-runtime': { ...runtime, jsx: capture(runtime.jsx), jsxs: capture(runtime.jsxs) },
  'react-dom': { ...require('react-dom'), createPortal: children => children },
}
new Function('require', 'module', 'exports', 'document', bundle.outputFiles[0].text)(
  id => dependencies[id] ?? require(id), compiled, compiled.exports, { body: {}, addEventListener() {} },
)
const { AssignmentBar, CandidateJobTitleField, JobTitleField, normalizeForm } = compiled.exports
const options = [{ id: 'manager', name: 'Manager', role: 'manager' }]
function render(recruiter, recruiters = options) {
  return renderToStaticMarkup(React.createElement(AssignmentBar, {
    assignment: { client: null, job: null, source: { key: 'other', label: 'Other' }, agency: null, recruiter,
      can: { job: false, source: false, agency: false, recruiter: true }, options: { clients: [], agencies: [], recruiters } },
    vacancyClientId: null, onChooseClient: assert.fail, saving: {}, errors: {}, onChange: () => { throw new Error('Rendering must not reassign a candidate') },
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

function overview(source, { sourceDetail, mapped = false, applications = [], canEdit = true, locked = mapped,
  jobTitle = 'Design Engineer', jobTitleSource = 'resume', vacancyClientId = null,
  onChooseClient = assert.fail, onChange = assert.fail, onSwitchApplication, onUnmap } = {}) {
  controls.clear()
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
      options: { clients: [{ id: 'client', name: 'Acme', jobs: [
        { orderId: 'order', title: 'Foreman', status: 'open', openings: 2 },
        { orderId: 'filled', title: 'Electrician', status: 'closed', openings: 0 },
      ] }], agencies: [], recruiters: [] },
    },
  })
  return renderToStaticMarkup(React.createElement(AssignmentBar, {
    assignment: form.assignment, applications: form.applications, activeApplicationId: form.application?.id ?? form.applications[0]?.id,
    pickersLocked: locked, vacancyClientId, onChooseClient, onSwitchApplication, onUnmap, saving: {}, errors: {}, onChange,
    jobTitleControl: React.createElement(CandidateJobTitleField, { candidate: form.candidate, onSave: assert.fail }),
  }))
}

test('Overview shows Client and one candidate Job field for unplaced and placed records across sources', () => {
  for (const [source, sourceDetail] of [['email'], ['whatsapp'], ['other', 'email_message:123'], ['other', 'whatsapp_message:123'], ['referral'], ['walk_in']]) {
    for (const mapped of [false, true]) {
      const html = overview(source, { sourceDetail, mapped, jobTitleSource: mapped ? 'manual' : 'resume' })
      assert.equal((html.match(/<label for="af-assign-client">Client<\/label>/g) ?? []).length, 1)
      assert.equal((html.match(/<label[^>]*>Job<\/label>/g) ?? []).length, 1)
      assert.match(html, /<label for="af-candidate-job-title">Job<\/label>/)
      assert.match(html, /<input[^>]+id="af-candidate-job-title"[^>]+value="Design Engineer"/)
      assert.ok(html.indexOf('for="af-assign-client"') < html.indexOf('for="af-candidate-job-title"'))
      assert.doesNotMatch(html, /Client \(optional\)|>Job title<\/label>|af-assign-job|Choose a client first|role="dialog"/)
      assert.doesNotMatch(html, /Set by staff|Worked out from|af-candidate-title-source/)
      if (mapped) assert.match(html, /Use automatic/)
      else assert.match(html, /aria-label="Client"/)
    }
  }
})

test('choosing a client opens the vacancy chooser and selecting an available vacancy sends only its order ID', () => {
  let clientId = null
  const changes = []
  const props = { onChooseClient: value => { clientId = value }, onChange: (...args) => changes.push(args) }
  overview('email', props)
  controls.get('af-assign-client')({ target: { value: 'client' } })
  assert.equal(clientId, 'client')
  assert.deepEqual(changes, [])
  const html = overview('email', { ...props, vacancyClientId: clientId })
  assert.match(html, /role="dialog"[^>]+aria-label="Client vacancy"/)
  assert.match(html, /<option value="order">Foreman/)
  assert.match(html, /<option value="filled" disabled="">Electrician/)
  controls.get('af-assign-job')({ target: { value: 'order' } })
  assert.deepEqual(changes, [['job', { orderId: 'order' }]])
})

test('the context action opens the chooser at the saved client and an empty chooser lists every client\'s jobs (the client is optional)', async () => {
  const page = await readFile(new URL('../src/screens/candidates/application-form.tsx', import.meta.url), 'utf8')
  assert.match(page, /<ContextStrip\b[^]*?onOpen=\{\(\) => \{ selectTab\('overview'\); setVacancyClientId\(form\.assignment\.client\?\.id \?\? ''\) \}\}/)
  assert.match(page, /vacancyClientId=\{vacancyClientId\} onChooseClient=\{setVacancyClientId\}/)
  const html = overview('whatsapp', { vacancyClientId: '' })
  assert.match(html, /id="af-vacancy-client"[^>]*aria-label="Client"/)
  assert.doesNotMatch(html, /id="af-assign-job"[^>]*aria-label="Vacancy"[^>]*disabled/, 'a job can be picked with no client chosen')
  assert.match(html, /<option value="order">Foreman · 2 openings · Acme<\/option>/, 'each job names its client when no client is chosen')
  assert.match(html, /Client \(optional\)/)

  const locked = overview('email', { mapped: true, vacancyClientId: 'client', onUnmap: () => {} })
  assert.match(locked, /id="af-assign-job" aria-disabled="true"[^>]*>[\s\S]*?Foreman<\/span>/)
  assert.match(locked, /Unmap candidate/)
  assert.match(locked, /value="Design Engineer"/)
  assert.doesNotMatch(overview('email', { mapped: true, vacancyClientId: 'client' }), /Unmap candidate/)
})

test('locked and read-only users can switch existing applications without assigning a vacancy', () => {
  const applications = [{ id: 'placement', orderId: 'order', status: 'active', position: 'Foreman' },
    { id: 'second', orderId: 'second-order', status: 'closed', position: 'Welder' }]
  for (const canEdit of [false, true]) {
    let selected
    const html = overview('email', { mapped: true, applications, canEdit, vacancyClientId: 'client', onSwitchApplication: id => { selected = id } })
    assert.match(html, /value="app:second"/)
    assert.doesNotMatch(html, /value="filled"|Unmap candidate/)
    controls.get('af-assign-job')({ target: { value: 'app:second' } })
    assert.equal(selected, 'second')
  }
})

test('read-only Overview shows the saved or missing designation independently of the mapped vacancy', () => {
  const html = overview('whatsapp', { canEdit: false, mapped: true, jobTitle: '', jobTitleSource: '' })
  assert.match(html, /id="af-candidate-job-title">Review job title<\/p>/)
  assert.doesNotMatch(html, /<input[^>]+id="af-candidate-job-title"|Use automatic|Driver|af-assign-job/)
  const saved = overview('email', { canEdit: false })
  assert.match(saved, /id="af-candidate-job-title">Design Engineer<\/p>/)
  assert.doesNotMatch(saved, /Worked out from|af-candidate-title-source|Use automatic/)
})

test('Edit Profile shows only the title label and the applicable Use automatic action', () => {
  for (const [original, source, value, useAutomatic, canReset] of [
    ['Engineer', 'resume', 'Engineer', false, false],
    ['Engineer', 'manual', 'Engineer', false, true],
    ['Engineer', 'resume', 'Design Engineer', false, true],
    ['Engineer', 'manual', '', true, false],
    ['Engineer', 'manual', '', false, false],
    ['', '', '', false, false],
  ]) {
    const html = renderToStaticMarkup(React.createElement(JobTitleField, { original, source, value, useAutomatic, onChange: assert.fail }))
    assert.equal(html.replace(/<[^>]+>/g, ''), canReset ? 'Job titleUse automatic' : 'Job title')
    assert.ok(html.includes(`value="${value}"`))
    assert.ok(html.includes(`placeholder="${useAutomatic ? 'Automatic job title' : 'Type a job title'}"`))
    assert.doesNotMatch(html, /aria-describedby|ui-field-hint/)
  }
})
