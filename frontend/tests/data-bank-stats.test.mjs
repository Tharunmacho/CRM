import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import React from 'react'
import ts from 'typescript'
import { withRoleLabels } from './fixtures/role-labels-url.mjs'


// data-bank-stats.ts imports data-bank-pools.ts: transpile that one to a temp module the import can reach.
const poolsSource = await readFile(new URL('../src/features/candidates/data-bank-pools.ts', import.meta.url), 'utf8')
const poolsJs = ts.transpileModule(poolsSource, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
const poolsUrl = `data:text/javascript;base64,${Buffer.from(withRoleLabels(poolsJs)).toString('base64')}`
const statsSource = await readFile(new URL('../src/features/candidates/data-bank-stats.ts', import.meta.url), 'utf8')
const statsJs = ts.transpileModule(statsSource, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText.replace("'./data-bank-pools'", `'${poolsUrl}'`)
const stats = await import(`data:text/javascript;base64,${Buffer.from(withRoleLabels(statsJs)).toString('base64')}`)
const pools = await import(poolsUrl)
// The filters read the exact job title rule from job-title-summary.ts, which imports only the pure excel-table helpers.
const esm = source => ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
const dataUrl = js => `data:text/javascript;base64,${Buffer.from(js).toString('base64')}`
const excelUrl = dataUrl(esm(await readFile(new URL('../src/shared/lib/excel-table.ts', import.meta.url), 'utf8')))
const summary = await import(dataUrl(esm(await readFile(new URL('../src/features/candidates/job-title-summary.ts', import.meta.url), 'utf8'))
  .replace("'@/shared/lib/excel-table'", `'${excelUrl}'`)))

// Exercise the real filter component without loading its CSS or unrelated column dialogs.
const columnSource = await readFile(new URL('../src/features/candidates/components/data-bank-columns.tsx', import.meta.url), 'utf8')
const columnTree = ts.createSourceFile('columns.tsx', columnSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const sourceLabel = columnTree.statements.find(statement => ts.isVariableStatement(statement)
  && statement.declarationList.declarations.some(declaration => declaration.name.getText(columnTree) === 'SOURCE_LABEL'))
const labels = {}
new Function('exports', ts.transpileModule(sourceLabel.getText(columnTree), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText)(labels)
const filterSource = await readFile(new URL('../src/features/candidates/components/data-bank-filters.tsx', import.meta.url), 'utf8')
const filterTree = ts.createSourceFile('filters.tsx', filterSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
const filterJs = ts.transpileModule(filterTree.statements.filter(statement => !ts.isImportDeclaration(statement))
  .map(statement => statement.getText(filterTree)).join('\n'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText
const components = {}
const bindings = { ...stats, ...labels, PRD_COLUMNS: pools.PRD_COLUMNS, NEVER_MAPPED: 'Never mapped to a job', ChevronDown: 'svg', X: 'svg',
  exactJobTitle: summary.exactJobTitle, OTHERS_LABEL: summary.OTHERS_LABEL,
  Select: 'select', Field: 'label', Input: 'input', cn: (...values) => values.filter(Boolean).join(' '),
  stageByNo: number => ({ title: `Workflow ${number}` }), TOTAL_STAGES: 12 }
new Function('exports', 'React', ...Object.keys(bindings), filterJs)(components, React, ...Object.values(bindings))
const noop = () => {}
const filterProps = (overrides = {}) => ({
  me: { id: 'u1', role: 'staff' }, filters: {}, onFilter: noop, pool: 'all', onPool: noop,
  staff: '', onStaff: noop, users: [], skills: [], onSkills: noop, skillMode: 'all', onSkillMode: noop,
  skillStatus: 'all', onSkillStatus: noop, coverage: { data: null, loading: false, error: '' },
  moreOpen: false, onMoreToggle: noop, canClear: false, onClear: noop, ...overrides,
})
const descendants = node => React.Children.toArray(node).flatMap(child => React.isValidElement(child)
  ? [child, ...descendants(child.props.children)] : [])
const findLabel = (tree, label) => descendants(tree).find(node => node.props['aria-label'] === label)

test('source is visible in the main filter bar and preserves the backend source values', () => {
  const changes = []
  const tree = components.DataBankFilters(filterProps({ filters: { source: 'Walk-in' }, onFilter: (...args) => changes.push(args) }))
  const bar = descendants(tree).find(node => node.props.className === 'dbt-bar')
  const source = findLabel(bar, 'Filter by Source')
  assert.ok(source)
  assert.equal(source.props.value, 'Walk-in')
  assert.deepEqual(descendants(source).filter(node => node.type === 'option').map(node => node.props.value),
    ['', 'Email', 'WhatsApp', 'Walk-in', 'Referral', 'Other'])
  source.props.onChange({ target: { value: 'Referral' } })
  assert.deepEqual(changes, [['source', 'Referral']])
  assert.equal(findLabel(bar, 'Filter by Last stage'), undefined)
  assert.ok(findLabel(bar, 'Filter by Status'))
  assert.equal(descendants(tree).filter(node => node.props['aria-label'] === 'Filter by Source').length, 1)
  assert.equal(findLabel(tree, 'Some of these filters are active'), undefined)
})

test('an existing last-stage selection remains available in More filters and marks hidden filters active', () => {
  const changes = []
  const tree = components.DataBankFilters(filterProps({ filters: { stage: '12' }, onFilter: (...args) => changes.push(args) }))
  const more = descendants(tree).find(node => node.props.id === 'db-more-filters')
  const stage = findLabel(more, 'Filter by Last stage')
  assert.equal(more.props.hidden, true)
  assert.equal(stage.props.value, '12')
  assert.ok(findLabel(tree, 'Some of these filters are active'))
  stage.props.onChange({ target: { value: '' } })
  assert.deepEqual(changes, [['stage', '']])
})

test('the last stage filter offers Never mapped first, then the stages; there is no travel filter for any role', () => {
  for (const role of ['staff', 'manager', 'admin']) {
    const tree = components.DataBankFilters(filterProps({ me: { id: 'u1', role } }))
    const stage = findLabel(tree, 'Filter by Last stage')
    const options = descendants(stage).filter(node => node.type === 'option').map(node => [node.props.value, node.props.children])
    assert.deepEqual(options.slice(0, 3), [['', 'Any stage'], ['0', 'Never mapped to a job'], ['1', 'Stage 1 · Workflow 1']])
    assert.equal(options.length, 2 + 12)
    assert.equal(findLabel(tree, 'Filter by travel'), undefined, role)
    // nobody in the Data Bank is on a job or has travelled: the status filter offers only what a Data Bank row can be
    assert.deepEqual(descendants(findLabel(tree, 'Filter by Status')).filter(node => node.type === 'option').map(node => node.props.children), ['Any status', 'New', 'Closed'])
  }
})

test('a title picked in the Job title summary shows as a chip that clears it; a typed job title stays in More filters', () => {
  const changes = []
  const tree = components.DataBankFilters(filterProps({ filters: { job_title: '"Chef"' }, onFilter: (...args) => changes.push(args) }))
  const chip = findLabel(tree, 'Remove the job title filter: Chef')
  assert.equal(chip.props.className, 'db-chip')
  assert.deepEqual(React.Children.toArray(chip.props.children).filter(child => typeof child === 'string'), ['Job title: ', 'Chef'])
  chip.props.onClick()
  assert.deepEqual(changes, [['job_title', '']])
  const others = findLabel(components.DataBankFilters(filterProps({ filters: { job_title: '""' } })), 'Remove the job title filter: no job title')
  assert.ok(React.Children.toArray(others.props.children).includes('Others (no job title)'))
  const typed = components.DataBankFilters(filterProps({ filters: { job_title: 'chef' } }))
  assert.equal(descendants(typed).some(node => node.props.className === 'db-chips'), false)
  assert.ok(findLabel(typed, 'Some of these filters are active'))
})

const counts = { all: 4, declined: 1, rejected: 2, unassigned: 3 }

test('primary cards show each server pool count and Profile review stays in More filters', () => {
  const cards = stats.statCards(counts, 'needs_review')
  assert.deepEqual(cards.map(card => [card.label, card.value]), [['Resumes', 4], ['Declined', 1], ['Rejected', 2], ['Unassigned', 3]])
  assert.ok(cards.every(card => !card.active))
  for (const role of ['admin', 'manager', 'staff']) {
    const tree = components.DataBankFilters(filterProps({ me: { id: 'u1', role }, pool: 'needs_review', moreOpen: true }))
    const more = descendants(tree).find(node => node.props.id === 'db-more-filters')
    const reviews = node => descendants(node).filter(child => child.type === 'option' && child.props.children === 'Profile review')
    assert.equal(reviews(tree).length, 1)
    assert.equal(reviews(more)[0].props.value, 'needs_review')
  }
})

test('each pool toggles independently and a zero stays muted only while inactive', () => {
  const cards = stats.statCards({ all: 4, declined: 0, rejected: 0, unassigned: 0 }, 'all')
  assert.equal(cards[0].active, true)
  assert.equal(stats.poolAfterCardPress('needs_review', cards[0]), 'all')
  for (const card of cards.slice(1)) {
    assert.equal(card.muted, true)
    assert.equal(stats.poolAfterCardPress('all', card), card.pool)
    assert.equal(stats.poolAfterCardPress(card.pool, card), 'all')
    const active = stats.statCards({ [card.pool]: 0 }, card.pool).filter(item => item.active)
    assert.deepEqual(active.map(item => [item.pool, item.muted]), [[card.pool, false]])
  }
  assert.ok(stats.statCards({}, null).every(card => !card.active && card.value === undefined))
})

test('the visible filters follow the role and Staff is only for admin and manager', () => {
  assert.deepEqual(stats.visibleFilters('admin'), ['scope', 'source', 'status', 'staff'])
  assert.deepEqual(stats.visibleFilters('manager'), ['scope', 'source', 'status', 'staff'])
  assert.deepEqual(stats.visibleFilters('staff'), ['source', 'status'])
  assert.deepEqual([...stats.MORE_FILTER_SELECTS], ['pool', 'stage', 'passport'])
})

test('Everyone / My candidates maps to the staff filter', () => {
  assert.equal(stats.scopeValue('', 'u1'), 'everyone')
  assert.equal(stats.scopeValue('u1', 'u1'), 'mine')
  assert.equal(stats.scopeValue('u2', 'u1'), 'other')
  assert.equal(stats.staffForScope('mine', 'u1'), 'u1')
  assert.equal(stats.staffForScope('everyone', 'u1'), '')
})

test('the list selector exposes outcomes and assignment separately to each role', () => {
  for (const role of ['admin', 'manager', 'staff']) {
    const tree = components.DataBankFilters(filterProps({ me: { id: 'u1', role }, pool: 'rejected', moreOpen: true }))
    const select = findLabel(tree, 'Show list')
    assert.equal(select.props.value, 'rejected')
    const options = descendants(select).filter(node => node.type === 'option')
    const expected = ['all', 'declined', 'rejected', 'unassigned', 'needs_review', 'not_interested']
    assert.deepEqual(options.map(node => node.props.value), expected.filter(value => role !== 'staff' || value !== 'unassigned'))
    assert.equal(options[0].props.children, role === 'staff' ? 'All my candidates' : 'Everyone')
  }
})
