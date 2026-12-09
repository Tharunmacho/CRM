import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'
import { build } from 'esbuild'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import ts from 'typescript'

/*
 * Shell first: the session answer (who is signed in) opens the sidebar and top bar at once, and the workspace snapshot,
 * the slow read, fills the content area when it lands. Both reads start side by side from index.html, and only for a
 * browser that says someone is signed in, never on the sign-in page.
 */

const root = fileURLToPath(new URL('../', import.meta.url))
const read = (file) => readFile(path.join(root, file), 'utf8')
const html = await read('index.html')
const store = await read('src/shared/state/crm-store.tsx')
const shell = await read('src/app/layout/app-shell.tsx')
const loading = await read('src/shared/ui/page-loading.tsx')

// The early-read script exactly as the dev server serves it (the build fills the same two placeholders).
const earlyScript = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)]
  .map((match) => match[1]).find((script) => script.includes('__crmEarly'))
  .replace('__CRM_API_BASE__', '').replace('__CRM_CHUNK_TABLE__', '{}')

function openPage({ pathname = '/', cookie = '', respond = () => Response.json({}) } = {}) {
  const started = []
  const window = {}
  const context = vm.createContext({
    window,
    location: { pathname },
    document: { cookie, createElement: () => ({}), head: { appendChild() {} } },
    Date,
    fetch: (url, init) => { started.push({ url, init }); return Promise.resolve(respond(url)) },
  })
  context.window.fetch = context.fetch
  vm.runInContext(earlyScript, context, { filename: 'index.html early reads' })
  return { started, early: context.window.__crmEarly }
}

const SESSION = '/auth/session'
const DESK = '/bootstrap?compact=true&slim=true'

test('a signed-in browser starts the session and the workspace reads side by side, before the bundle loads', () => {
  for (const pathname of ['/', '/tasks', '/candidates/c-1']) {
    const { started, early } = openPage({ pathname, cookie: 'theme=dark; crm_uid=user-1' })
    assert.deepEqual(started.map((call) => call.url), [`/api${SESSION}`, `/api${DESK}`], pathname)
    assert.ok(started.every((call) => call.init.credentials === 'include'))
    assert.deepEqual(Object.keys(early).sort(), ['desk', 'session'])
    assert.equal(early.session.path, SESSION)
    assert.equal(early.desk.path, DESK)
  }
})

test('an anonymous visit and the sign-in page start only the cheap session read, never the workspace', () => {
  for (const [pathname, cookie] of [['/', ''], ['/tasks', 'theme=dark'], ['/', 'xcrm_uid=user-1'], ['/login', 'crm_uid=user-1'], ['/login/', 'crm_uid=user-1']]) {
    const { started, early } = openPage({ pathname, cookie })
    assert.deepEqual(started.map((call) => call.url), [`/api${SESSION}`], `${pathname} with "${cookie}"`)
    assert.deepEqual(Object.keys(early), ['session'])
  }
  assert.doesNotMatch(earlyScript, /workspace=true/, 'the session read no longer waits for the workspace')
})

test('the store takes over both early reads by the same paths, and reads alongside by the same rule', async () => {
  assert.match(store, new RegExp(`const sessionPath = '${SESSION}'`))
  assert.match(store, /takeEarlyRead<\{ me: User \| null \}>\('session', sessionPath\)/)
  assert.match(store, new RegExp(`const deskPath = '${DESK.replace(/[?]/g, '\\?')}'`))
  assert.match(store, /early \? await takeEarlyRead<Bootstrap & DeskWire>\('desk', deskPath\) : null/)
  assert.match(store, /signedInUserHint\(\) !== null && window\.location\.pathname\.replace\(\/\\\/\+\$\/, ''\) !== '\/login'/)

  // And the hand-over itself: what index.html started is what the store receives.
  const { outputText } = ts.transpileModule(await read('src/shared/api/client.ts'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  })
  const { takeEarlyRead } = await import(`data:text/javascript;base64,${Buffer.from(outputText).toString('base64')}`)
  const me = { id: 'user-1', name: 'Asha' }
  const { early } = openPage({
    cookie: 'crm_uid=user-1',
    respond: (url) => Response.json(url.endsWith(SESSION) ? { me } : { me, candidates: [], revision: 'r1' }),
  })
  globalThis.window = { __crmEarly: early }
  try {
    assert.deepEqual(await takeEarlyRead('session', SESSION), { me })
    assert.deepEqual(await takeEarlyRead('desk', DESK), { me, candidates: [], revision: 'r1' })
  } finally {
    delete globalThis.window
  }
})

test('the session answer opens the shell; the workspace read is separate and its failure stays in the content area', () => {
  // The session check is its own request, apart from the workspace reads, and sets `ready` itself.
  assert.match(store, /const sessions = useRef\(createLatestRequest<User \| null>\(\)\)\.current/)
  assert.match(store, /return sessions\.run\(/)
  // Startup: both reads at once when the browser says someone is signed in.
  assert.match(store, /void startSession\(\{ background: Boolean\(hydrated\), early: true, alongside: workspaceExpected\(\) \}\)/)
  // Signing in completes on the session answer; the workspace is already on its way.
  assert.match(store, /await startSession\(\{ alongside: true, required: true \}\)/)
  // A failed first read is shown in the content area (workspaceError), not as the full-screen error (loadError).
  assert.match(store, /\} else if \(!loaded\.current\) \{\s*\/\/[^\n]*\n\s*setWorkspaceError\(message\)/)
  assert.match(store, /retryWorkspace = useCallback\(async \(\) => \{\s*setWorkspaceError\(null\)\s*lastLoadedAt\.current = 0\s*try \{\s*await loadWorkspace\(\{ replace: true \}\)/)
  // Nobody signed in: a workspace read still travelling is dropped with everything it would bring.
  assert.match(store, /requests\.invalidate\(\) \/\/ a workspace read still on its way must not bring anything back\s*clearSession\(\)/)
})

test('polls, the badge pulse and the live stream start only once the workspace has landed, as before', () => {
  assert.match(store, /if \(!ready \|\| !me \|\| loadError \|\| !workspaceLoaded\) \{/) // inbox pulse: the snapshot seeds the badge
  assert.match(store, /if \(!me \|\| !ready \|\| !workspaceLoaded\) return/) // notifications
  assert.match(store, /if \(!me\?\.id \|\| !workspaceLoaded\) return\s*live\.start\(\)/) // the live stream
  assert.match(store, /if \(!me\?\.id \|\| !ready \|\| !workspaceLoaded\) return/) // live workspace reloads
})

test('the shell gates only its content area on the workspace, with the shared skeleton and a retry of the workspace read', () => {
  assert.match(shell, /\{store\.workspaceLoaded \? \(\s*<Suspense fallback=\{<PageLoading [^\n]*\/>\}>\s*<Outlet \/>\s*<\/Suspense>\s*\) : \(\s*<WorkspaceLoading error=\{store\.workspaceError\} onRetry=\{\(\) => void store\.retryWorkspace\(\)\}/)
  assert.match(loading, /const WORKSPACE_SLOW_MS = 15_000/, 'the slow note waits for a genuinely long wait, not 6 seconds')
})

const bundle = await build({
  entryPoints: [path.join(root, 'src/shared/ui/page-loading.tsx')],
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic',
  alias: { '@': path.join(root, 'src') },
  external: ['react', 'react-dom', 'react/jsx-runtime', 'lucide-react'],
  loader: { '.css': 'empty' }, logLevel: 'silent',
})
const compiled = { exports: {} }
new Function('require', 'module', 'exports', bundle.outputFiles[0].text)(createRequire(import.meta.url), compiled, compiled.exports)
const { WorkspaceLoading } = compiled.exports
const render = (props) => renderToStaticMarkup(React.createElement(WorkspaceLoading, { onRetry: () => {}, error: null, ...props }))

test('while the workspace loads the content area shows the page skeleton, shaped like the page', () => {
  const list = render({})
  assert.match(list, /role="status" aria-label="Opening your workspace" aria-busy="true"/)
  assert.doesNotMatch(list, /taking longer than usual|Try again|sk-back/)
  assert.match(render({ variant: 'detail' }), /sk-back/)
})

test('a failed workspace read shows its reason with a retry, inside the content area', () => {
  const failed = render({ error: 'Cannot reach the server. Check your connection and try again.' })
  assert.match(failed, /role="alert"/)
  assert.match(failed, /Cannot reach the server/)
  assert.match(failed, /<button type="button" class="workspace-loading-retry">Try again<\/button>/)
  assert.doesNotMatch(failed, /is-fullscreen|splash/)
})
