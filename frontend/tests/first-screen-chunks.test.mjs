import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { brotliDecompressSync, gunzipSync } from 'node:zlib'
import { test } from 'node:test'
import { build } from 'vite'
import { precompress } from '../scripts/precompress.mjs'

/*
 * The dashboard is the first screen after sign-in, and each file it needs is a round trip on a far server over HTTP/1.1.
 * The build is made once (nothing written) and the files the first screen downloads are counted from it.
 */
const result = await build({
  root: fileURLToPath(new URL('..', import.meta.url)),
  logLevel: 'silent',
  build: { write: false, reportCompressedSize: false },
})
assert.ok(!Array.isArray(result) && 'output' in result)
const output = result.output
const chunks = output.filter((item) => item.type === 'chunk')
const byFile = new Map(chunks.map((chunk) => [chunk.fileName, chunk]))
const entry = chunks.find((chunk) => chunk.isEntry)
const html = String(output.find((item) => item.type === 'asset' && item.fileName === 'index.html').source)
const table = JSON.parse(html.match(/var chunks = (\{[^\n]+\})/)[1])

function closure(start, seen = new Set()) {
  for (const next of byFile.get(start)?.imports ?? []) if (!seen.has(next)) { seen.add(next); closure(next, seen) }
  return seen
}

test('the dashboard cold start downloads a handful of script files, not dozens', () => {
  const files = new Set([entry.fileName, ...closure(entry.fileName)])
  for (const url of table['/']) if (url.endsWith('.js')) { const name = url.slice(1); files.add(name); for (const dep of closure(name)) files.add(dep) }
  assert.ok(files.size <= 14, `dashboard first screen needs ${files.size} script files: ${[...files].join(', ')}`)
  assert.ok(![...files].some((name) => name.includes('vendor-charts')), 'charts stay out of the first screen')
  assert.ok(![...files].some((name) => /application-form|leads-|reports-/.test(name)), 'other screens stay out of the first screen')
})

test('every icon is in one shared file, not one file per icon', () => {
  const icons = chunks.filter((chunk) => chunk.name === 'vendor-icons')
  assert.equal(icons.length, 1)
  const tiny = chunks.filter((chunk) => chunk.code.length < 1500 && /lucide-react v0/.test(chunk.code))
  assert.deepEqual(tiny.map((chunk) => chunk.fileName), [], 'no chunk holds a single icon')
  assert.ok(entry.imports.includes(icons[0].fileName), 'the entry preloads the icons with the rest of its static imports')
})

test('no shared chunk imports the entry back (a cycle would run module code before its imports exist)', () => {
  const core = chunks.find((chunk) => chunk.name === 'app-core')
  assert.ok(core, 'the shell and dashboard helpers are one shared chunk')
  assert.ok(!closure(core.fileName).has(entry.fileName), 'app-core does not import the entry')
  assert.ok(!core.dynamicImports.length, 'app-core loads no screen')
})

test('precompress writes brotli and gzip copies that decode to the original and skips what is not worth it', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'crm-precompress-'))
  try {
    await mkdir(path.join(dir, 'assets'))
    const script = Buffer.from('export const x = "synthetic bundle text";\n'.repeat(200))
    await writeFile(path.join(dir, 'assets', 'app-abc123.js'), script)
    await writeFile(path.join(dir, 'assets', 'tiny.js'), 'x')
    await writeFile(path.join(dir, 'assets', 'font.woff2'), Buffer.alloc(4000, 7))
    const rows = await precompress(dir)
    assert.deepEqual(rows.map((row) => path.basename(row.file)), ['app-abc123.js'])
    const names = (await readdir(path.join(dir, 'assets'))).sort()
    assert.deepEqual(names, ['app-abc123.js', 'app-abc123.js.br', 'app-abc123.js.gz', 'font.woff2', 'tiny.js'])
    assert.deepEqual(brotliDecompressSync(await readFile(path.join(dir, 'assets', 'app-abc123.js.br'))), script)
    assert.deepEqual(gunzipSync(await readFile(path.join(dir, 'assets', 'app-abc123.js.gz'))), script)
    assert.ok(rows[0].br < rows[0].gz && rows[0].gz < rows[0].raw)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
