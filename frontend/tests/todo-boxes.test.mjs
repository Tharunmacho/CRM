import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

const read = relative => readFile(new URL(relative, import.meta.url), 'utf8')
const KEYS = ['recruitment', 'admin', 'passport', 'meetings', 'interviews', 'receivables', 'payables', 'priority']

test('the style module holds all eight keys in order with title, two title lines, icon and a distinct hue', async () => {
  const src = await read('../src/screens/todos/todo-box-style.ts')
  assert.match(src, /export const BOX_STYLE/)
  assert.match(src, /export const boxStyleOf/)
  const found = [...src.matchAll(/^  (\w+): \{ title: '([^']+)', titleMain: '([^']+)', titleSub: '([^']+)', icon: (\w+), hue: (\d+) \}/gm)]
  assert.deepEqual(found.map(match => match[1]), KEYS)
  assert.deepEqual(found.map(match => `${match[3]} | ${match[4]}`), [
    'Recruitment | Follow-up', 'Admin | Follow-up', 'Passport | Register', 'Meetings | & Appointments', 'Interviews | Follow-up', 'Receivables | Collection', 'Payables | Payments', 'Priority | Private'])
  assert.deepEqual(found.map(match => match[2]), ['Recruitment Follow-up', 'Admin Follow-up', 'Passport', 'Meetings & Appointments', 'Interviews', 'Receivables', 'Payables', 'Priority'])
  assert.equal(new Set(found.map(match => match[6])).size, 8, 'eight different hues')
  assert.equal(new Set(found.map(match => match[5])).size, 8, 'eight different icons')
})

test('the titles match the sheet model, so the sheet header and the tile never drift apart', async () => {
  const model = await read('../src/screens/todos/sheet-model.ts')
  const style = await read('../src/screens/todos/todo-box-style.ts')
  for (const match of style.matchAll(/title: '([^']+)', titleMain/g)) assert.ok(model.includes(`label: '${match[1]}'`), match[1])
})

test('a tile is ONE link named by its two lines, with the icon, the two lines and the number chip, and nothing else', async () => {
  const tsx = await read('../src/screens/todos/todo-boxes.tsx')
  assert.match(tsx, /import '@\/styles\/todo-boxes\.css'/)
  assert.match(tsx, /sections\.map\(\(section, index\)/)
  assert.match(tsx, /String\(index \+ 1\)\.padStart\(2, '0'\)/)
  assert.match(tsx, /<Link [^>]*className="tb-box" data-box=\{section\.key\}/)
  assert.match(tsx, /aria-label=\{`\$\{style\.titleMain\} \$\{style\.titleSub\}`\}/)
  for (const part of ['tb-icon', 'tb-main', 'tb-sub', 'tb-no']) assert.ok(tsx.includes(part), part)
  assert.equal((tsx.match(/<Link /g) ?? []).length, 1)
  for (const gone of ['tb-link', 'tb-foot', 'tb-caption', 'View ', 'count', 'pending']) assert.ok(!tsx.includes(gone), `no ${gone} in a tile`)
})

test('the stylesheet exposes the colour contract per box in light and dark, with generous gaps and two/three columns', async () => {
  const css = await read('../src/styles/todo-boxes.css')
  const rule = selector => {
    const start = css.indexOf(`\n${selector} { --box: `)
    if (start < 0) return null
    return css.slice(start, css.indexOf('}', start)).match(/--box: (#[0-9a-f]{6}); --box-ink: (#[0-9a-f]{6});/)
  }
  for (const key of KEYS) {
    assert.ok(rule(`[data-box='${key}']`), `${key} light`)
    assert.ok(rule(`:root[data-theme='dark'] [data-box='${key}']`), `${key} dark`)
  }
  const light = KEYS.map(key => rule(`[data-box='${key}']`)[1])
  assert.equal(new Set(light).size, 8, 'eight different colours')
  for (const name of ['--box-soft', '--box-line', '--box-on']) assert.ok(css.includes(`${name}:`), name)
  assert.match(css, /\.tb-grid \{ --tb-gap: 30px;/)
  assert.match(css, /grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/)
  assert.match(css, /@media \(min-width: 1200px\) \{ \.tb-grid \{ grid-template-columns: repeat\(3, minmax\(0, 1fr\)\)/)
  assert.match(css, /--tb-gap: 16px;/)
  assert.match(css, /\.tb-box:focus-visible \{ outline: 3px solid var\(--box\)/)
  assert.match(css, /prefers-reduced-motion: reduce/)
})

test('seven tiles sit four above three on wide screens, the MD\'s eight four above four', async () => {
  const css = await read('../src/styles/todo-boxes.css')
  const tsx = await read('../src/screens/todos/todo-boxes.tsx')
  assert.match(tsx, /sections\.length >= 8 \? 'tb-grid tb-grid-md tb-grid-8' : sections\.length === 7 \? 'tb-grid tb-grid-md' : 'tb-grid'/)
  assert.match(css, /\.tb-grid-8 \.tb-box:nth-child\(n \+ 5\) \{ grid-column: span 3; \}/)
  assert.match(css, /\.tb-grid-md \{ grid-template-columns: repeat\(12,/)
  assert.match(css, /\.tb-grid-md \.tb-box \{ grid-column: span 3;/)
  assert.match(css, /\.tb-grid-md \.tb-box:nth-child\(n \+ 5\) \{ grid-column: span 4;/)
})
