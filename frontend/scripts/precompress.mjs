// Pre-compress the built site: writes `<file>.br` and `<file>.gz` next to every text file of the build.
//
//   node scripts/precompress.mjs [distDir]        (also runs at the end of `vite build`, see vite.config.ts)
//
// The server (backend/app/main.py) sends these files as they are, with Content-Encoding and Vary, instead of compressing the
// same bundle again for every visitor. Brotli at its top level makes the JavaScript about 15% smaller than gzip, which on a
// slow line is time saved on every first visit. Files that are already compressed (fonts, images) and files too small to
// matter are left alone, as is any file whose compressed form would not be smaller.
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { brotliCompress, constants, gzip } from 'node:zlib'
import { promisify } from 'node:util'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const brotli = promisify(brotliCompress)
const deflate = promisify(gzip)

/** Types worth compressing; woff2, webp, png and ico are compressed already. */
export const COMPRESSIBLE = /\.(?:js|mjs|css|html|svg|json|txt|xml|map)$/i
/** Below this a reply fits in one packet either way, and the extra file is not worth its lookup. */
export const MINIMUM_BYTES = 512

async function* walk(directory) {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name)
    if (entry.isDirectory()) yield* walk(full)
    else if (entry.isFile()) yield full
  }
}

async function compressOne(file) {
  const source = await readFile(file)
  if (source.length < MINIMUM_BYTES) return { file, raw: source.length, br: 0, gz: 0 }
  const [packedBrotli, packedGzip] = await Promise.all([
    brotli(source, {
      params: {
        [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
        [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT,
        [constants.BROTLI_PARAM_SIZE_HINT]: source.length,
      },
    }),
    deflate(source, { level: 9 }),
  ])
  const out = { file, raw: source.length, br: 0, gz: 0 }
  if (packedBrotli.length < source.length) { await writeFile(`${file}.br`, packedBrotli); out.br = packedBrotli.length }
  if (packedGzip.length < source.length) { await writeFile(`${file}.gz`, packedGzip); out.gz = packedGzip.length }
  return out
}

/** Compress every eligible file under `directory`; returns one `{ file, raw, br, gz }` row per file written (sizes in bytes). */
export async function precompress(directory) {
  const root = path.resolve(directory)
  if (!(await stat(root)).isDirectory()) throw new Error(`${root} is not a directory`)
  const files = []
  for await (const file of walk(root)) if (COMPRESSIBLE.test(file)) files.push(file)
  const rows = []
  // Brotli at level 11 is CPU-bound; a few at a time keeps a small build machine responsive.
  const queue = [...files]
  const workers = Array.from({ length: 4 }, async () => {
    for (let file = queue.pop(); file; file = queue.pop()) {
      const row = await compressOne(file)
      if (row.br || row.gz) rows.push(row)
    }
  })
  await Promise.all(workers)
  return rows
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rows = await precompress(process.argv[2] ?? 'dist')
  const sum = (key) => rows.reduce((total, row) => total + row[key], 0)
  console.log(`precompressed ${rows.length} files: ${(sum('raw') / 1024).toFixed(0)} KB raw, ${(sum('gz') / 1024).toFixed(0)} KB gzip, ${(sum('br') / 1024).toFixed(0)} KB brotli`)
}
