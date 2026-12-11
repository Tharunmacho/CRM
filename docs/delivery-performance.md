# Delivery performance: how the app reaches the browser

Scope: the bytes and requests between the server and the browser on the first visit after a deploy (cold cache) and on
revisits. API speed and the state code are covered in `docs/performance.md`.

## What was slow, measured from the build

The production site answers over HTTP/1.1 straight from uvicorn (`Server: uvicorn`, no HTTP/2), and a new connection costs
0.3-0.55 s. HTTP/1.1 fetches six files at a time per origin, so every extra file is, roughly, a fraction of a round trip
the user waits for. Two things made the first screen needlessly expensive:

1. **Too many files.** The dashboard's cold start needed 47 files: besides the entry, React, the shell and the dashboard it
   fetched 28 single-icon files (0.3-0.5 KB each) and about a dozen small shared modules (0.2-22 KB). The icon rule in
   `vite.config.ts` ("icons the entry already imports stay in the entry, the rest share `vendor-icons`") never took effect:
   a build had about 90 one-icon files and no `vendor-icons` chunk at all.
2. **Compression on every request.** `main.py` gzipped every JS/CSS reply at level 5 on the fly, for each visitor, on the
   same event loop that serves the API. The shell and public files (`index.html`, fonts, logos) never answered
   `If-None-Match`, so a revisit downloaded them again.

Charts, Leads and the Application form were already out of the first screen (verified: the dashboard's static import
closure contains none of them; `report-recharts` is a lazy import inside the reports screens). `index.html` already starts
`/api/auth/session` and `/api/bootstrap` before the bundle arrives and already preloads the shell and screen chunks of the
current URL (the `crm-early-chunks` plugin); that part was left as it is.

## Dashboard cold start, before and after

Files the browser downloads before the dashboard can paint (entry closure plus the shell and dashboard chunks of the early
chunk table, and their CSS). Sizes are the whole closure; gzip is level 9, brotli level 11.

| | files | raw | gzip | brotli |
|---|---|---|---|---|
| before (47 files: 42 JS + 5 CSS) | 47 | 646.7 KB | 192.4 KB | 166.7 KB |
| after (12 files: 7 JS + 5 CSS) | 12 | 700.0 KB | 189.1 KB | 163.5 KB |

Raw is larger because `vendor-icons` carries every icon the app uses (80 KB, 13.6 KB gzip) instead of the 28 the dashboard
needs; compressed it is smaller, and the compressed icons and shared code are cached for good after the first visit.
Before this change the server sent that closure gzipped on the fly (level 5, so a little more than the gzip column);
now it sends brotli for every browser that accepts it.

The after list: `index.css` 173 KB, `vendor-react` 159 KB, `app-core` 143 KB, `vendor-icons` 80 KB, `index` 58 KB,
`app-shell.css` 23 KB, `vendor-router` 23 KB, `app-shell` 19 KB, `dashboard.css` 11 KB, `dashboard` 9 KB and two CSS files
under 2 KB.

Other first screens (files / gzip KB, before to after): inbox 72 to 22 / 228 to 234, clients 73 to 33 / 222 to 231,
jobs 72 to 31 / 241 to 250, add-candidate 76 to 29 / 255 to 262, data-bank 84 to 42 / 253 to 261, leads 91 to 38 / 302 to 302,
reports 67 to 25 / 256 to 253, tasks 78 to 29 / 247 to 242, users 67 to 26 / 206 to 215. The sign-in page (entry only) went
from 4 files / 134 KB to 7 files / 171 KB gzip, because the state layer and the icons now come with the entry; it is all
code the dashboard needs a moment later, so a person who signs in downloads the same total.

`node frontend/scripts/bundle-report.mjs dist` prints the older per-route report; the numbers above came from following the
static imports of `dist/index.html` plus its early chunk table.

## What changed

Build (`frontend/vite.config.ts`, `frontend/scripts/precompress.mjs`):

- `vendor-icons`: every `lucide-react` module goes into one chunk. It is a static import of the entry, so `index.html`
  preloads it with React and the router.
- `app-core`: a fixed list of small shared modules (date formatting, attendance clock, daily report and daily work models,
  report downloads, overlay and workspace primitives, lead gate, ...) plus the state layer Rollup pulls in with them is one
  chunk. It imports only vendor chunks, never the entry (a cycle would run module code before its imports exist); the test
  below checks that. `experimentalMinChunkSize` was tried and rejected: it merged a module that imports the charts library
  into a chunk the Clients screen loads, adding 100 KB gzip there.
- After `vite build`, every `.js .css .html .svg .json .txt` file of `dist` of 512 bytes or more gets a `.br` (level 11) and
  a `.gz` (level 9) copy next to it (143 files, 3.5 MB raw to 0.99 MB gzip / 0.87 MB brotli). Run it by hand with
  `node frontend/scripts/precompress.mjs dist`. Fonts, images and tiny files are skipped.

Server (`backend/app/main.py`):

- `/assets/*` and the SPA fallback share one responder, `_static_reply`. It sends the `.br` copy when the browser accepts
  `br`, else the `.gz` copy, else the plain file (the existing on-the-fly gzip still covers a build without copies).
  Headers: the original `Content-Type`, `Content-Encoding`, `Vary: Accept-Encoding`, `Content-Length`, an ETag per encoding.
- Conditional requests: `If-None-Match` (or `If-Modified-Since` when it is absent) gets an empty 304 carrying the cache
  headers. This now also covers `index.html` and the public files, which never had it.
- A copy is ignored when it is older than its source by more than 2 s (a rebuilt file), is empty, or resolves outside the
  build directory. A `Range` request is answered from the plain file.
- Caching: `/assets` stays `public, max-age=31536000, immutable`; `index.html` stays `no-cache` (so it is re-checked with a
  cheap 304 and a deploy reaches everyone); fonts, logos and flags changed from `max-age=86400` to
  `max-age=86400, stale-while-revalidate=604800` (shown from the cache, refreshed in the background).
- A missing `/assets/...` file is still a 404, never `index.html`. `HEAD` now works on the shell and assets (it was 405).
- The handlers are plain `def` routes, so the file stats run in the thread pool and the body is streamed by Starlette.
- `.webp`, `.woff2` and `.mjs` get explicit content types (the platform table does not always know them).

Process (`backend/app/runtime.py`): uvicorn now starts with `--timeout-keep-alive 75` (default 5 s). The reverse proxy reuses
its connections to the app; an idle one closed after 5 s makes the next request pay a new connect, or a 502 if the close
races it.

`nixpacks.toml` and the `Dockerfile` needed no change: both already run `npm run build` (which now writes the copies) and
copy all of `dist`.

## Tests

- `frontend/tests/first-screen-chunks.test.mjs`: the dashboard cold start needs 14 script files or fewer and none of
  charts, Leads, Reports or the Application form; one `vendor-icons` chunk and no one-icon chunk; `app-core` does not import
  the entry; `precompress` writes copies that decode to the original and skips tiny and already-compressed files.
- `backend/tests/test_static_spa.py`: brotli preferred, gzip fallback, `q=0`, plain with `Vary`, per-encoding ETag and 304,
  `If-Modified-Since`, ranges, stale copy, symlinked copy, missing asset, shell revalidation, public files, HEAD, content types.
- `backend/tests/test_runtime.py`: the keep-alive flag.

## Not verified here (needs the real deployment)

- Real-network timings: nothing here was measured in a browser or against the production domain. The 8-19 s downloads of
  a 45 KB script are not explained by chunking; they point at the server or the path to it (event loop busy with API work,
  a throttled link, or the proxy buffering). After the deploy compare `curl -s -o /dev/null -w "%{time_starttransfer} %{time_total} %{size_download}\n" -H "accept-encoding: br" https://crm.careindiaoverseas.com/assets/<entry>.js`
  with the same request for `/api/health`; if the static file is still slow, the cause is outside the application.
- Whether Dokploy's proxy passes `Content-Encoding: br` through unchanged (it should; a proxy that recompresses or strips
  it would show up as `content-encoding: gzip` or none on that curl).
- The biggest remaining wins are outside this repository: HTTP/2 or HTTP/3 and TLS session resumption at the proxy (one
  connection instead of six, no 0.3-0.55 s handshake per extra connection), or a CDN in front of `/assets`, `/fonts` and
  `/brand` (the build is immutable and cacheable at the edge, which removes the far-server latency for every static byte).
- Render-blocking CSS: `index-*.css` (173 KB, 31 KB gzip) is every global stylesheet imported by `src/main.tsx` and blocks
  first paint. Splitting it needs changes under `frontend/src/styles` and `main.tsx`, which belong to the screens' owners.
