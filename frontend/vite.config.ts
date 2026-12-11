import { defineConfig, loadEnv, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'
import path from 'node:path'
import { precompress } from './scripts/precompress.mjs'

/** First screen of each top-level URL (the file Vite turns into that route's chunk). */
const SCREENS: Record<string, string> = {
  '/': 'src/screens/dashboard/dashboard.tsx',
  '/inbox': 'src/screens/inbox/inbox.tsx',
  '/clients': 'src/screens/clients/clients.tsx',
  '/jobs': 'src/screens/jobs/jobs.tsx',
  '/add-candidate': 'src/screens/candidates/add-candidate.tsx',
  '/data-bank': 'src/screens/candidates/data-bank.tsx',
  '/leads': 'src/screens/leads/leads.tsx',
  '/leads/import': 'src/screens/leads/leads.tsx',
  '/reports': 'src/screens/reports/reports.tsx',
  '/tasks': 'src/screens/tasks/tasks.tsx',
  '/users': 'src/screens/users/users.tsx',
}
const SHELL = 'src/app/layout/app-shell.tsx'

/**
 * Lets index.html fetch the app shell and the first screen's code alongside the entry bundle.
 *
 * Both are lazy chunks, so the browser would otherwise discover them only after the entry bundle ran, the
 * session answered and the shell rendered: a chain of downloads before the first screen. The list below is
 * built from the real bundle (chunk names are hashed), so it can never point at a stale file.
 */
function earlyChunks(apiBase = ''): Plugin {
  let base = '/'
  return {
    name: 'crm-early-chunks',
    configResolved(config) {
      base = config.base.endsWith('/') ? config.base : `${config.base}/`
    },
    transformIndexHtml: {
      order: 'post',
      handler(html, ctx) {
        const bundle = ctx.bundle
        const withBase = (text: string) => text.replace('__CRM_API_BASE__', JSON.stringify(apiBase).slice(1, -1))
        if (!bundle) return withBase(html.replace('__CRM_CHUNK_TABLE__', '{}'))
        const chunks = Object.values(bundle).filter((item) => item.type === 'chunk')
        const byName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]))
        const closure = (start: string, seen = new Set<string>()) => {
          const pending = [start]
          while (pending.length) {
            const name = pending.pop() as string
            if (seen.has(name)) continue
            seen.add(name)
            for (const next of byName.get(name)?.imports ?? []) pending.push(next)
          }
          return seen
        }
        const entry = chunks.find((chunk) => chunk.isEntry)
        const inEntry = entry ? closure(entry.fileName) : new Set<string>()
        // Rollup can combine a screen with another module and omit its facade ID.
        const find = (source: string) => chunks.find((chunk) =>
          chunk.moduleIds.some((id) => id.replace(/\\/g, '/').endsWith('/' + source)))
        const files = (...sources: string[]) => {
          const names = new Set<string>()
          for (const source of sources) {
            const chunk = find(source)
            if (chunk) closure(chunk.fileName, names)
          }
          const urls: string[] = []
          for (const name of names) {
            if (inEntry.has(name)) continue
            urls.push(`${base}${name}`)
            for (const css of byName.get(name)?.viteMetadata?.importedCss ?? []) urls.push(`${base}${css}`)
          }
          return urls
        }
        const table: Record<string, string[]> = {}
        for (const [route, source] of Object.entries(SCREENS)) table[route] = files(SHELL, source)
        return withBase(html.replace('__CRM_CHUNK_TABLE__', JSON.stringify(table)))
      },
    },
  }
}

/**
 * Writes `.br` and `.gz` copies of every text file of the finished build (see scripts/precompress.mjs), so the server
 * can send a ready-made compressed file instead of compressing the bundle again for each visitor.
 */
function precompressBuild(): Plugin {
  let outDir = ''
  let writes = true
  return {
    name: 'crm-precompress',
    apply: 'build',
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir)
      writes = config.build.write !== false && !config.build.ssr
    },
    async closeBundle() {
      if (!writes) return
      const rows = await precompress(outDir)
      const sum = (key: 'raw' | 'br' | 'gz') => rows.reduce((total, row) => total + row[key], 0)
      console.log(`crm-precompress: ${rows.length} files, ${(sum('raw') / 1024).toFixed(0)} KB raw -> ${(sum('gz') / 1024).toFixed(0)} KB gzip / ${(sum('br') / 1024).toFixed(0)} KB brotli`)
    },
  }
}

/**
 * The small modules the app shell and the dashboard both import (date formatting, the attendance clock, the daily report and
 * daily work models, report downloads, the overlay and workspace primitives), plus the state layer Rollup pulls in with them.
 * Other lazy screens import them too, so Rollup made each its own 0.3-22 KB chunk: about thirty extra requests, each a round
 * trip on HTTP/1.1, before the dashboard could paint. One file costs the sign-in page and the screens that need only part of
 * it some KB of code they would fetch a moment later anyway, which is far cheaper than the round trips. The chunk must only
 * import vendor chunks, never the entry back (tests/first-screen-chunks.test.mjs).
 */
const APP_CORE = new RegExp('/src/(?:'
  + 'shared/lib/(?:format|feed|phone)\\.ts'
  + '|shared/api/download\\.ts'
  + '|shared/ui/(?:overlay|workspace)\\.tsx'
  + '|features/daily-report/(?:daily-report-api|daily-report-view|use-agency-today|use-day-reminder)\\.ts'
  + '|features/daily-report/reminder-banner\\.tsx'
  + '|features/daily-work/(?:daily-work-model|use-daily-work)\\.ts'
  + '|features/attendance/(?:attendance-context\\.tsx|presence-reporter\\.ts|clock-intent\\.ts|model\\.ts)'
  + '|features/travelled/travelled-(?:api|model)\\.ts'
  + '|features/reports/report-api\\.ts'
  + '|features/leads/lead-gate\\.ts'
  + '|features/candidates/(?:candidate-access|data-bank-assignment)\\.ts'
  + '|features/dashboard/summary\\.ts'
  + ')$')

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, __dirname, 'API_')
  const apiBase = loadEnv(mode, __dirname, 'VITE_').VITE_API_URL ?? ''

  return {
    plugins: [react(), earlyChunks(apiBase), precompressBuild()],
    resolve: { alias: { '@': path.resolve(__dirname, './src') } },
    build: {
      rollupOptions: {
        output: {
          // Libraries change far less often than the app, so keeping them in their own files means a deploy
          // does not make every returning visitor download React again; charts stay out of every screen
          // except Reports.
          manualChunks(id) {
            if (!id.includes('node_modules')) return APP_CORE.test(id.replace(/\\/g, '/')) ? 'app-core' : undefined
            if (/node_modules\/date-fns\//.test(id)) return 'app-core'
            // clsx and tailwind-merge are used by every screen. Left unassigned, clsx was pulled into the charts chunk
            // (its other importer), so the entry bundle statically imported 375 KB of recharts on every page load.
            if (/node_modules\/(react|react-dom|scheduler|clsx|tailwind-merge)\//.test(id)) return 'vendor-react'
            if (/node_modules\/(react-router|react-router-dom|@remix-run)\//.test(id)) return 'vendor-router'
            // lucide-react is one module per icon, and a screen that used an icon another screen also used got a chunk of its own
            // (about 90 files of 0.3-0.5 KB). The dashboard alone fetched 28 of them: on a slow, far connection one HTTP/1.1
            // request is a round trip, so those cost more than the 160 KB of React. Every icon goes into one file instead
            // (about 45 KB, 8 KB compressed, cached across screens and deploys that do not change the icon set). It is a static
            // import of the entry, so index.html's modulepreload fetches it alongside the entry. (An earlier rule kept the icons
            // the entry imports inside the entry and grouped only the rest; it never took effect, every icon stayed a file.)
            if (/node_modules\/lucide-react\//.test(id)) return 'vendor-icons'
            if (/node_modules\/(recharts|d3-[^/]+|victory-vendor|recharts-scale|internmap|decimal\.js-light)\//.test(id)) return 'vendor-charts'
            return undefined
          },
        },
      },
    },
    server: {
      port: 5173,
      // Transform the shell and Candidate form before first navigation as well as
      // login. Only these entry graphs are warmed; optional dialogs remain lazy.
      warmup: {
        clientFiles: ['./index.html', './src/main.tsx', './src/screens/auth/login.tsx',
          './src/app/layout/app-shell.tsx', './src/screens/candidates/add-candidate.tsx'],
      },
      proxy: {
        '/api': {
          target: env.API_PROXY_TARGET || 'http://127.0.0.1:8000',
          changeOrigin: true,
        },
      },
    },
  }
})
