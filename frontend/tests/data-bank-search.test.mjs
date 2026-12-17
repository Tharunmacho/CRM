import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

async function load(path) {
  const source = await readFile(new URL(path, import.meta.url), 'utf8')
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
}

const search = await load('../src/features/candidates/data-bank-search.ts')

test('classification choices follow the list scope and allow either classification to be switched', () => {
  const list = new URLSearchParams({ bank: 'true', bank_context: 'true', staff: 'asha', pool: 'declined', q: 'welder', sort: 'name', direction: 'asc',
    column_filters: JSON.stringify({ industry: 'Manufacturing', sector: 'Fabrication', job_title: '"Welder"' }) })
  list.append('skills', 'mig welding')
  const options = new URL(search.classificationOptionsPath(list.toString()), 'http://localhost')
  assert.equal(options.pathname, '/candidates/classification-options')
  assert.deepEqual(Object.fromEntries(options.searchParams), {
    bank: 'true', bank_context: 'true', staff: 'asha', pool: 'declined', q: 'welder', skills: 'mig welding',
    column_filters: JSON.stringify({ job_title: '"Welder"' }),
  })
  assert.deepEqual(search.classificationChoices(['Fabrication', 'Fabrication'], 'Construction'), [
    ['Construction', 'Construction'], ['Fabrication', 'Fabrication'],
  ])
})

test('comma separated terms are trimmed, collapsed and de-duplicated like the server does', () => {
  assert.deepEqual(search.searchTerms(' Ravi ,, agent   kumar , RAVI,'), ['Ravi', 'agent kumar'])
  assert.deepEqual(search.searchTerms(''), [])
  assert.deepEqual(search.searchTerms(' , '), [])
  assert.equal(search.normalizeSearch('ravi, '), 'ravi')
  assert.equal(search.normalizeSearch('ravi,  agent  kumar'), 'ravi,agent kumar')
  // a trailing comma or space is not a new search
  assert.equal(search.normalizeSearch('ravi,'), search.normalizeSearch('ravi'))
})

test('an agent is the typed referrer, never the pointer automatic intake stores', () => {
  assert.equal(search.agentName({ sourceDetail: ' Suresh Agent ' }), 'Suresh Agent')
  assert.equal(search.agentName({ sourceDetail: 'email_message:abc-123' }), '')
  assert.equal(search.agentName({ sourceDetail: 'whatsapp_message:1' }), '')
  assert.equal(search.agentName({ sourceDetail: 'person_review:7' }), '')
  assert.equal(search.agentName({ sourceDetail: 'lead_sheet:7' }), '')
  assert.equal(search.agentName({ sourceDetail: 'Bulk import', source: 'other' }), '')
  assert.equal(search.agentName({ sourceDetail: 'Bulk import', source: 'referral' }), 'Bulk import')
  assert.equal(search.agentName({}), '')
  assert.equal(search.agentName({ sourceDetail: null }), '')
})

test('positions read as title, client and country; candidates without an order form "No job yet"', () => {
  const group = { orderId: 'o-1', title: 'Welder', company: 'Al Noor', client: 'Gulf Hiring', country: 'UAE', city: null, orderStatus: 'open', resumes: 2 }
  assert.equal(search.groupTitle(group), 'Welder')
  assert.equal(search.groupMeta(group), 'Al Noor · Gulf Hiring · UAE')
  assert.equal(search.groupMeta({ ...group, client: 'al noor' }), 'Al Noor · UAE')
  assert.equal(search.groupKey(group), 'o-1')
  const none = { ...group, orderId: null, title: null, company: null, client: null, country: null }
  assert.equal(search.groupTitle(none), 'No job yet')
  assert.equal(search.groupKey(none), 'none')
  assert.equal(search.groupMeta(none), 'Not matched to an order')
  assert.equal(search.resumeCount(1), '1 resume')
  assert.equal(search.resumeCount(0), '0 resumes')
})

test('the title query and candidate scope reach the list, workbook, groups, and skill counts', () => {
  const filters = {
    query: '  Design  Engineer, C++, design engineer, ', pool: 'all', staff: 'recruiter-1', mineNew: true,
    columnFilters: { source: 'Email' }, skills: ['CAD', 'C++'], skillMode: 'any',
    missingSkills: false, sort: { key: 'added', dir: 'desc' },
  }
  const { searched, filterQuery, facetParams } = search.bankQueries(filters)
  assert.equal(searched, 'Design Engineer,C++')
  const facets = new URLSearchParams(facetParams)
  assert.deepEqual(Object.fromEntries(facets), {
    q: searched, bank: 'true', bank_context: 'true', pool: 'all', staff: 'recruiter-1', mine_new: 'true',
    column_filters: '{"source":"Email"}',
  })
  const list = new URLSearchParams(filterQuery)
  for (const [key, value] of facets) assert.equal(list.get(key), value)
  assert.deepEqual(list.getAll('skills'), filters.skills)
  assert.equal(list.get('sort'), 'added')
  assert.equal(list.has('page'), false)
  const groups = new URL(search.positionGroupsPath(filterQuery), 'https://example.test')
  assert.equal(groups.searchParams.toString(), filterQuery)
  const page = new URL(search.groupResumesPath(filterQuery, 'o/1', 2, 25), groups)
  assert.equal(page.searchParams.get('position_id'), 'o/1')
  assert.equal(page.searchParams.get('page'), '2')
  assert.equal(page.searchParams.get('page_size'), '25')
  for (const key of list.keys()) assert.deepEqual(page.searchParams.getAll(key), list.getAll(key))
  assert.equal(search.groupResumesPath('q=ravi', 'none', 0, 25), '/candidates?q=ravi&bank=true&bank_context=true&position_id=none&page=0&page_size=25')
  assert.equal(search.positionGroupsPath('q=ravi'), '/candidates/position-groups?q=ravi&bank=true&bank_context=true')

  assert.deepEqual(search.bankQueries({ ...filters, query: searched }), { searched, filterQuery, facetParams })
  const next = search.bankQueries({ ...filters, query: 'Welder', mineNew: false, staff: '' })
  for (const key of ['filterQuery', 'facetParams']) {
    const params = new URLSearchParams(next[key])
    assert.equal(params.get('q'), 'Welder')
    assert.equal(params.has('mine_new'), false)
    assert.equal(params.has('staff'), false)
  }
  assert.equal(search.bankQueries({ ...filters, skills: [], missingSkills: true }).facetParams, facetParams)
})

test('a new bank search resets pagination, takes the server total, and leaves Matching facets independent', async () => {
  const read = path => readFile(new URL(path, import.meta.url), 'utf8')
  const page = await read('../src/screens/candidates/data-bank.tsx')
  assert.match(page, /setPage\(0\)[^\n]*\[filterQuery, pageSize\]/)
  assert.match(page, /if \(filtersChanged && page !== 0\) return/)
  assert.match(page, /if \(!controller\.signal\.aborted\) setSnapshot\(\{ \.\.\.data, size: pageSize, scope: filterQuery \}\)/)
  assert.match(page, /const total = result\?\.total \?\? 0/)
  assert.match(page, /countLine\(mineNew, total, onFile\)/)
  assert.match(page, /useSkillFacets\(facetParams,/)
  const hook = await read('../src/features/candidates/use-skill-facets.ts')
  assert.match(hook, /snapshot\?\.key === params/)
  const matching = await read('../src/features/jobs/components/candidate-match-drawer.tsx')
  assert.match(matching, /useSkillFacets\('matchable=true', revision\)/)
  assert.doesNotMatch(matching, /bankQueries|bank_context/)
})

test('highlighting marks every searched term in any case, including regex characters', () => {
  assert.deepEqual(search.highlightParts('Ravi Kumar', ['ravi']), [{ text: 'Ravi', hit: true }, { text: ' Kumar', hit: false }])
  assert.deepEqual(search.highlightParts('Suresh Agent', ['AGENT', 'sur']), [{ text: 'Sur', hit: true }, { text: 'esh ', hit: false }, { text: 'Agent', hit: true }])
  assert.deepEqual(search.highlightParts('A+B (x)', ['+', '(x)']).filter(part => part.hit).map(part => part.text), ['+', '(x)'])
  assert.deepEqual(search.highlightParts('Nobody', []), [{ text: 'Nobody', hit: false }])
  assert.deepEqual(search.highlightParts('', ['a']), [{ text: '', hit: false }])
})
