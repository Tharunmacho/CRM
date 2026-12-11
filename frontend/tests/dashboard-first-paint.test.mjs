import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'
import ts from 'typescript'

/*
 * The Dashboard paints as soon as the session answers: the heading, the eight cards and the two graph frames are there at
 * once, every card fills in when its own read lands, and only the figures counted from the workspace snapshot (Clients,
 * Jobs, Email in Data Bank and the two graphs) wait for it, showing a shimmer instead of a zero. No request is held back
 * by the workspace: the card reads and the daily-report reminder start with the page, beside the snapshot.
 */

const read = (path) => readFile(new URL(`../src/${path}`, import.meta.url), 'utf8')
const load = async (path) => {
  const js = ts.transpileModule(await read(path), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText
  return import(`data:text/javascript;base64,${Buffer.from(js).toString('base64')}`)
}
const { cardFigure } = await load('features/dashboard/card-figure.ts')
const dashboard = await read('screens/dashboard/dashboard.tsx')
const graph = await read('features/dashboard/components/source-graph.tsx')
const shell = await read('app/layout/app-shell.tsx')

test('a card with its own read shows its number the moment that read answers, whatever the workspace is doing', () => {
  const own = { fromWorkspace: false, workspaceLoaded: false, failed: false }
  assert.deepEqual(cardFigure(42, own), { state: 'ready', value: 42 })
  assert.deepEqual(cardFigure(0, own), { state: 'ready', value: 0 }, 'a real zero is a figure')
  assert.deepEqual(cardFigure(null, own), { state: 'waiting' })
  assert.deepEqual(cardFigure(null, { ...own, failed: true }), { state: 'failed' })
})

test('a card counted from the workspace has no figure until the workspace lands: never a false zero', () => {
  const counted = { fromWorkspace: true, workspaceLoaded: false, failed: false }
  assert.deepEqual(cardFigure(0, counted), { state: 'waiting' })
  assert.deepEqual(cardFigure(0, { ...counted, failed: true }), { state: 'failed' })
  assert.deepEqual(cardFigure(0, { ...counted, workspaceLoaded: true }), { state: 'ready', value: 0 })
  assert.deepEqual(cardFigure(31, { ...counted, workspaceLoaded: true }), { state: 'ready', value: 31 })
})

test('the Dashboard has no full-page wait for the workspace and keeps every read above its only return', () => {
  assert.doesNotMatch(dashboard, /WorkspaceLoading/)
  assert.doesNotMatch(dashboard, /if \(!store\.workspaceLoaded\) return/)
  assert.equal(dashboard.match(/^  return </gm)?.length, 1, 'one return, after every hook')
  assert.ok(dashboard.indexOf('useCurrentProcessCount(') < dashboard.indexOf('\n  return <'))
  // The reminder is part of the page from the first paint, so its read starts with the others instead of after the snapshot.
  assert.ok(dashboard.indexOf('<ReminderBanner />') > dashboard.indexOf('\n  return <'))
  assert.match(dashboard, /const FROM_WORKSPACE = new Set\(\['inbox', 'clients', 'jobs'\]\)/)
  assert.match(dashboard, /cardFigure\(card\.value, \{ fromWorkspace: FROM_WORKSPACE\.has\(card\.key\), workspaceLoaded: store\.workspaceLoaded/)
})

test('a failed workspace read is said in place of the graphs, with a retry, while the cards with their own reads still fill in', () => {
  assert.match(dashboard, /store\.workspaceError && !store\.workspaceLoaded\s+\? <SnapshotState error=\{store\.workspaceError\} onRetry=\{\(\) => void store\.retryWorkspace\(\)\} \/>/)
  assert.match(dashboard, /loading=\{!store\.workspaceLoaded\}/)
})

test('every read of the Dashboard is scoped to the signed-in person, so nothing of one account can show for another', () => {
  for (const [, path] of dashboard.matchAll(/useReportData<[^>]+>\(([^\n]+)/g)) assert.match(path, /store\.me\.id/, path)
  assert.match(dashboard, /useTravelled\(EMPTY_FILTERS, `\$\{store\.me\.id\}:\$\{store\.me\.role\}`\)/)
})

test('the graph frames keep their place while the candidates load and show no figures, no zeros and no "No candidates" line', () => {
  assert.match(graph, /loading = false/)
  assert.match(graph, /<b>\{loading \? '–' : number\(slice\.value\)\}<\/b>/)
  assert.match(graph, /\{loading \? 'Counting candidates…' : all === 0 \?/)
  assert.match(graph, /loading \? <span className="sk sg-wait" \/>/)
})

test('the shell opens the Dashboard beside the workspace read instead of behind it', () => {
  assert.match(shell, /const loadsAlongsideWorkspace = location\.pathname === '\/'/)
  assert.match(shell, /store\.workspaceLoaded \|\| loadsAlongsideWorkspace \?/)
})
