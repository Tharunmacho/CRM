import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { StaticRouter } from 'react-router-dom/server.js'
import ts from 'typescript'

function moduleUrl(source) {
  const { outputText } = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  })
  return `data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`
}

const skillsUrl = moduleUrl(await readFile(new URL('../src/features/candidates/candidate-skills.ts', import.meta.url), 'utf8'))
const idsUrl = moduleUrl(await readFile(new URL('../src/features/candidates/candidate-ids.ts', import.meta.url), 'utf8'))
const source = await readFile(new URL('../src/features/jobs/candidate-matching.ts', import.meta.url), 'utf8')
const { matchesCandidate } = await import(moduleUrl(source.replace('@/features/candidates/candidate-skills', skillsUrl).replace('@/features/candidates/candidate-ids', idsUrl)))
const candidate = {
  name: 'Ravi Kumar', phone: '9876543210', email: 'ravi@example.test',
  passportNo: 'P123456', currentCity: 'New Delhi', designations: ['TIG Welder'],
  totalExperience: 3.5, skills: ['TIG Welding', 'Pipe Fitting'],
  ownerId: 'staff-2', resumeText: 'Experience operating a crane.',
}
const filters = {
  designation: '', minExperience: '', passport: 'any', owner: 'all', location: '', skills: [], skillMode: 'all',
}

test('all order filters apply together using recorded facts and normalized labels', () => {
  const selected = { ...filters, designation: ' tig  welder ', minExperience: '3.5', passport: 'present', owner: 'staff-2', location: ' DELHI ', skills: ['tig welding', 'pipe fitting'] }
  assert.equal(matchesCandidate(candidate, selected, 'Ravi'), true)
  for (const changed of [
    { designation: 'Welder' }, { minExperience: '4' }, { passport: 'missing' },
    { owner: 'staff-1' }, { location: 'Mumbai' }, { skills: ['TIG Welding', 'CNC'] },
  ]) assert.equal(matchesCandidate(candidate, { ...selected, ...changed }, ''), false)
})

test('skill matching distinguishes exact skills from resume search and supports any/all', () => {
  assert.equal(matchesCandidate(candidate, { ...filters, skills: ['Welding'] }, ''), false)
  assert.equal(matchesCandidate(candidate, { ...filters, skills: ['crane'] }, ''), false)
  assert.equal(matchesCandidate(candidate, filters, 'crane'), true)
  assert.equal(matchesCandidate(candidate, { ...filters, skills: ['tig welding', 'CNC'], skillMode: 'any' }, ''), true)
  assert.equal(matchesCandidate(candidate, { ...filters, skills: ['tig welding', 'CNC'], skillMode: 'all' }, ''), false)
})

test('blank passport values are missing and invalid experience filters cannot match', () => {
  const missingPassport = { ...candidate, passportNo: '   ' }
  assert.equal(matchesCandidate(missingPassport, { ...filters, passport: 'missing' }, ''), true)
  assert.equal(matchesCandidate(missingPassport, { ...filters, passport: 'present' }, ''), false)
  for (const minimum of ['-1', 'invalid', 'Infinity']) {
    assert.equal(matchesCandidate(candidate, { ...filters, minExperience: minimum }, ''), false)
  }
})

test('contact, passport, designation, and location are searchable without inventing facts', () => {
  for (const query of ['ravi@example.test', 'P123456', 'tig   welder', 'new delhi', '9876543210']) {
    assert.equal(matchesCandidate(candidate, filters, query), true)
  }
  assert.equal(matchesCandidate(candidate, filters, 'Java developer'), false)
})

test('no generated ID (Data Bank ID, Traveller ID, CRM reference) finds a candidate; the name does', () => {
  const withIds = { ...candidate, careId: 'CI-26-27-001', travellerId: 'CI 01' }
  for (const query of ['CI-26-27-001', 'ci 01', 'CAN-009']) assert.equal(matchesCandidate(withIds, filters, query), false, query)
  assert.equal(matchesCandidate(candidate, filters, candidate.name.split(' ')[0].toLowerCase()), true)
})

test('the job title shown for a candidate matches like a job they prefer (old candidates have no job preferred)', () => {
  const old = { ...candidate, designations: [], jobTitle: 'Welder', jobTitleSource: 'experience' }
  assert.equal(matchesCandidate(old, { ...filters, designation: ' welder ' }, ''), true)
  assert.equal(matchesCandidate(old, { ...filters, designation: 'Fitter' }, ''), false)
  assert.equal(matchesCandidate(old, filters, 'welder'), true, 'the search box finds the job title too')
  assert.equal(matchesCandidate({ ...old, jobTitle: null }, { ...filters, designation: 'Welder' }, ''), false)
  assert.equal(matchesCandidate({ ...old, jobTitle: '  ' }, { ...filters, designation: 'Welder' }, ''), false)
})

const read = file => readFile(new URL(`../src/${file}`, import.meta.url), 'utf8')
const require = createRequire(import.meta.url)
async function loadTs(file, dependencies = {}) {
  const { outputText } = ts.transpileModule(await read(file), {
    fileName: file, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  })
  const exports = {}
  new Function('require', 'exports', outputText)(id => dependencies[id] ?? require(id), exports)
  return exports
}

test('the per-job drawer pages the native table, clears hidden picks and exports the same filtered view', async () => {
  const drawer = await read('features/jobs/components/candidate-match-drawer.tsx')
  assert.match(drawer, /<DataTable compact stackBelow=\{false\} rows=\{result\.items\}/)
  assert.match(drawer, /pageSize=\{result.pageSize\} server=\{\{ page: result.page, total: result.total/)
  assert.match(drawer, /onPageChange: next => \{ setPicked\(\[\]\); setPage\(next\)/)
  assert.match(drawer, /setPicked\(allOnPage \? \[\] : workable.map\(candidate => candidate.id\)\)/)
  assert.match(drawer, /if \(saving \|\| !selected.length \|\| !orderOpen\) return/)
  assert.match(drawer, /fetchMatchPage\(scope, page, 20, controller.signal\)/)
  assert.match(drawer, /allMatchCandidates\(scope, controller.signal\)/)
  assert.match(drawer, /<ExcelButton size="sm" table=\{exportMatches\}/)
  assert.doesNotMatch(drawer, /jv-match-row|<MatchRow/)
  assert.match(await read('styles/jobs.css'), /\.jv-match-table \.ui-table-scroll \{ overflow-x: auto;/)
})

test('the table and Excel agree on titles, restrictions, evidence and scope across pages', async () => {
  const actor = { id: 'staff-2', role: 'staff' }
  const excel = await loadTs('shared/lib/excel-table.ts')
  const { dataTableExcel } = await loadTs('shared/ui/table-excel.ts', { '@/shared/lib/excel-table': excel })
  const access = await loadTs('features/candidates/candidate-access.ts', {
    '@/shared/model/role-labels': await loadTs('shared/model/role-labels.ts'),
  })
  const style = { '@/shared/lib/cn': await loadTs('shared/lib/cn.ts') }
  const primitives = await loadTs('shared/ui/primitives.tsx', { ...style, './control-context': {}, './select': {}, './use-auto-grow': {} })
  const { DataTable } = await loadTs('shared/ui/table.tsx', { ...style, './primitives': primitives, './display': {},
    './table-serial': await loadTs('shared/ui/table-serial.tsx', { '@/styles/table-serial.css': {} }), '@/styles/data-table.css': {} })
  const { matchResultColumns } = await loadTs('features/jobs/components/match-result-columns.tsx', {
    '@/features/candidates/candidate-access': access,
    '@/features/candidates/candidate-skills': await import(skillsUrl),
    '@/shared/ui/primitives': primitives,
  })
  const items = Array.from({ length: 205 }, (_, id) => ({
    ...candidate, id: String(id), name: `Candidate ${id}`, ownerId: id % 2 ? 'other' : actor.id,
    jobTitle: id % 2 ? '  Welder  ' : '  ', designations: ['Fitter'], status: 'not_interested',
    matchEvidence: { matchedSkills: ['TIG'], missingSkills: ['MIG'], meetsExperience: false },
  }))
  const request = new AbortController()
  const calls = []
  const api = { get: async (path, { signal }) => {
    const url = new URL(path, 'https://fixture.test')
    assert.equal(url.pathname, '/candidates/matching')
    assert.equal(signal, request.signal)
    const params = url.searchParams
    const page = Number(params.get('page')), size = Number(params.get('page_size'))
    calls.push([page, size])
    params.delete('page'); params.delete('page_size')
    assert.deepEqual(Object.fromEntries(params), { order_id: 'job/1', q: 'A & B', designation: 'Fitter', passport: 'present',
      location: 'New Delhi', skill_mode: 'any', sort: 'name', direction: 'asc', min_experience: '0', skills: 'MIG' })
    assert.deepEqual(params.getAll('skills'), ['TIG', 'MIG'])
    return { items: items.slice(page * size, (page + 1) * size), total: items.length }
  } }
  const { matchQuery, fetchMatchPage, allMatchCandidates } = await loadTs('features/jobs/match-results.ts', {
    '@/shared/api/client': { api }, '@/shared/lib/excel-table': excel,
  })
  const scope = matchQuery('job/1', 'A & B', { ...filters, designation: 'Fitter', passport: 'present', location: 'New Delhi',
    minExperience: '0', skills: ['TIG', 'MIG'], skillMode: 'any' })
  assert.equal(new URLSearchParams(matchQuery('job/1', '', { ...filters, owner: actor.id })).get('staff'), actor.id)
  const second = await fetchMatchPage(scope, 1, 20, request.signal)
  assert.equal(second.items[0].id, '20')
  const all = await allMatchCandidates(scope, request.signal)
  assert.deepEqual(calls, [[1, 20], [0, 100], [1, 100], [2, 100]])

  const options = { me: actor, recruiter: () => 'Recruiter', selected: ['20'], disabled: false, toggle() {} }
  const columns = matchResultColumns(options)
  const render = (columns) => renderToStaticMarkup(React.createElement(StaticRouter, null, React.createElement(DataTable, {
    columns, rows: second.items, rowKey: item => item.id, pageSize: 20, stackBelow: false,
    server: { page: 1, total: items.length, onPageChange() {} },
  })))
  const html = render(columns)
  assert.match(html, /class="ui-table-scroll[^"]*overflow-x-auto/)
  assert.doesNotMatch(html, /ui-table-stack-/)
  assert.match(html, /data-label="S.No"[^>]*>21<\/td>/)
  assert.match(html, /data-label="S.No"[^>]*>40<\/td>/)
  assert.match(html, /data-label="Job title"[^>]*><span[^>]*>Review job title</)
  assert.match(html, /data-label="Job title"[^>]*><span[^>]*>Welder</)
  assert.match(html, /data-label="Preferred jobs"[^>]*><span[^>]*>Fitter</)
  const checkbox = (markup, id) => markup.match(new RegExp('<input[^>]*aria-label="Select Candidate ' + id + '"[^>]*>'))[0]
  assert.match(checkbox(html, 20), /checked=/)
  assert.doesNotMatch(checkbox(html, 20), /disabled=/)
  assert.match(checkbox(html, 21), /disabled=/)
  assert.match(checkbox(render(matchResultColumns({ ...options, disabled: true })), 20), /disabled=/)
  const profileLink = html.match(/<a[^>]*href="\/candidates\/21"[^>]*>/)[0]
  assert.match(profileLink, /target="_blank"/)
  const body = excel.excelBody(dataTableExcel('matches.xlsx', columns, all))
  const cell = (row, header) => body.rows[row][body.columns.indexOf(header)]
  assert.deepEqual(body.rows.map(row => row[0]), Array.from({ length: 205 }, (_, i) => i + 1))
  assert.equal(cell(204, 'Candidate'), 'Candidate 204')
  assert.equal(cell(0, 'Job title'), 'Review job title')
  assert.equal(cell(1, 'Job title'), 'Welder')
  assert.equal(cell(0, 'Preferred jobs'), 'Fitter')
  assert.equal(cell(1, 'Has these skills'), 'TIG')
  assert.equal(cell(1, 'Skills not on profile'), 'MIG')
  assert.match(cell(1, 'Notes'), /assigned to Recruiter/)
  assert.match(cell(1, 'Notes'), /Not enough experience/)
  assert.match(cell(1, 'Notes'), /Said no to an earlier order/)
})
