import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

const removed = {
  'screens/candidates/add-candidate.tsx': /ac-savebar-copy|savebarStatus|We check the Data Bank for a duplicate first/,
  'screens/todos/worksheet.tsx': /className="td-sheet-sub"/,
  'screens/todos/sheet-section.tsx': /className="td-topics"|className="td-section-count"/,
  'screens/todos/sheet-summary.tsx': /className="td-kpi-sub"|Nothing carried over/,
  'features/reports/monthly-statement.tsx': /person\.notes\.map|data\.definitions\.map/,
}

for (const [file, captions] of Object.entries(removed)) {
  test(`${file} omits redundant captions`, async () => {
    const source = await readFile(new URL(`../src/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, captions)
  })
}
