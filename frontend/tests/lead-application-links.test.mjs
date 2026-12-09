import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom/server.js'

const src = fileURLToPath(new URL('../src/', import.meta.url))
const components = new URL('../src/features/leads/components/', import.meta.url)
const bundle = await build({
  entryPoints: [fileURLToPath(new URL('lead-columns.tsx', components))],
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  alias: { '@': src }, external: ['react', 'react-dom', 'react/jsx-runtime', 'react-router-dom', 'lucide-react'],
  loader: { '.css': 'empty' }, logLevel: 'silent',
})
const module = { exports: {} }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), module, module.exports)

function resumeCell(lead, block = null) {
  return renderToStaticMarkup(React.createElement(StaticRouter, { location: '/leads' },
    React.createElement(module.exports.ResumeCell, { lead: { status: 'new', ...lead }, block, onConvert: assert.fail, onUpload: assert.fail })))
}

test('In Data Bank opens the matched application with or without a resume, including when lead work is blocked', () => {
  for (const hasResume of [true, false]) {
    const html = resumeCell({ hasResume, matchedCandidateId: 'match /1' }, 'Read only')
    assert.match(html, /href="\/candidates\/match%20%2F1\/application">In Data Bank<\/a>/)
    assert.match(html, hasResume ? /<button[^>]*disabled[^>]*>Convert<\/button>/ : /<button[^>]*disabled[^>]*>[\s\S]*Upload<\/button>/)
  }
  assert.doesNotMatch(resumeCell({ hasResume: true }), /href=|In Data Bank/)
})

test('a linked lead opens its own application even if the row also has a different potential match', () => {
  const html = resumeCell({ candidateId: 'linked #2', candidateName: 'Asha', matchedCandidateId: 'other' })
  assert.match(html, /href="\/candidates\/linked%20%232\/application"><span>Candidate<\/span><b>Asha<\/b><\/a>/)
  assert.doesNotMatch(html, /In Data Bank|>Convert<|>Upload</)
})

test('drawer and conversion navigation use the correct candidate and linking remains an explicit gated action', async () => {
  const [drawer, convert] = await Promise.all(['lead-drawer.tsx', 'convert-dialog.tsx'].map(file => readFile(new URL(file, components), 'utf8')))
  assert.match(drawer, /shown\.candidateId && <Link[^>]*to=\{applicationFormHref\(shown\.candidateId\)\}/)
  assert.match(drawer, /shown\.matchedCandidateId && !shown\.candidateId && \([\s\S]*?<ApplicationFormButton candidateId=\{shown\.matchedCandidateId\}/)
  assert.match(convert, /onClick=\{\(\) => \{ onClose\(\); navigate\(applicationFormHref\(existing\.id\)\) \}\}>Open application form</)
  assert.match(convert, /disabled=\{busy \|\| Boolean\(blockedReason\)\}[^\n]*onClick=\{\(\) => void link\(\)\}>Link this lead</)
  const success = convert.slice(convert.indexOf('if (done || linked)'), convert.indexOf('title="Convert to candidate"'))
  assert.match(success, /done \? done\.candidate : \(linked as ExistingCandidate\)/)
  assert.equal(success.match(/<ApplicationFormButton candidateId=\{candidate\.id\}/g)?.length, 1)
  assert.match(success, /onClick=\{onClose\}>Done</)
  assert.doesNotMatch(success, />Open candidate<|navigate\(/)
})
