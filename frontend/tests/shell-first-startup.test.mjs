import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import vm from 'node:vm'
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
const workspace = await read('src/shared/state/workspace-read.ts')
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
    Date, AbortController,
    fetch: (url, init) => { started.push({ url, init }); return Promise.resolve(respond(url)) },
  })
  context.window.fetch = context.fetch
  vm.runInContext(earlyScript, context, { filename: 'index.html early reads' })
  return { started, early: context.window.__crmEarly }
}

const SESSION = '/auth/session'
const DESK = '/bootstrap?compact=true&slim=true'

test('a signed-in browser starts the session and the workspace reads side by side, before the bundle loads', () => {
  for (const pathname of ['/', '/tasks', '/users', '/candidates/c-1']) {
    const { started, early } = openPage({ pathname, cookie: 'theme=dark; crm_uid=user-1' })
    assert.deepEqual(started.map((call) => call.url), [`/api${SESSION}`, `/api${DESK}`], pathname)
    assert.ok(started.every((call) => call.init.credentials === 'include'))
    assert.deepEqual(Object.keys(early).sort(), ['desk', 'session'])
    assert.equal(early.session.path, SESSION)
    assert.equal(early.desk.path, DESK)
  }
})

test('a direct Users visit preloads the guarded route module', async () => {
  const routes = await read('src/app/routes.tsx')
  const vite = await read('vite.config.ts')
  assert.match(vite, /'\/users': 'src\/screens\/users\/users\.tsx'/)
  assert.match(routes, /const UsersPage = lazy\(loaders\['users\/users'\]\)/)
  assert.match(routes, /path="users"\s+element=\{\s*<Require capability="user_management">\s*<UsersPage \/>/)
  const code = ts.transpileModule(routes, {
    fileName: 'routes.tsx',
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText
  for (const pathname of ['/users', '/users/', '/login', '/users-other']) {
    const imports = []
    new Function('require', 'exports', 'window', code)(name => {
      imports.push(name)
      return name === 'react' ? React : {}
    }, {}, { location: { pathname } })
    await Promise.resolve()
    assert.equal(imports.includes('@/screens/users/users'), pathname === '/users' || pathname === '/users/', pathname)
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

test('a signed-in session without a readable hint starts the desk before a slow bundle arrives', async () => {
  const desk = Promise.withResolvers()
  const { started } = openPage({ respond: url => {
    if (url.endsWith(DESK)) desk.resolve()
    return Response.json({ me: { id: 'user-1' } })
  } })
  assert.equal(started.length, 1)
  await desk.promise
  assert.deepEqual(started.map(call => call.url), [`/api${SESSION}`, `/api${DESK}`])
})

test('the hintless HTML fallback leaves a claimed session or an anonymous answer alone', async () => {
  for (const claimed of [false, true]) {
    const parsed = Promise.withResolvers()
    const decoding = Promise.withResolvers()
    const { started, early } = openPage({ respond: () => ({
      ok: true, clone: () => ({ json: () => { decoding.resolve(); return parsed.promise } }),
    }) })
    await decoding.promise
    if (claimed) delete early.session
    parsed.resolve({ me: claimed ? { id: 'user-1' } : null })
    await new Promise(setImmediate)
    assert.deepEqual(started.map(call => call.url), ['/api/auth/session'])
  }
})

test('the store takes over both early reads by the same paths, and reads alongside by the same rule', async () => {
  assert.match(store, new RegExp(`const sessionPath = '${SESSION}'`))
  assert.match(store, /takeEarlyRead<\{ me: User \| null \}>\('session', sessionPath, signal\)/)
  assert.match(workspace, new RegExp(`const deskPath = '${DESK.replace(/[?]/g, '\\?')}'`))
  assert.match(workspace, /early \? await takeEarlyRead<Bootstrap & DeskWire>\('desk', deskPath, signal\) : null/)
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
  assert.match(store, /const checked = sessions\.run\(/)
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

test('the Dashboard paints beside the workspace read and the candidate profile waits for it behind its own loading state', async () => {
  assert.match(shell, /store\.workspaceLoaded \|\| loadsAlongsideWorkspace/)
  assert.match(shell, /location\.pathname === '\/' \|\| !!matchPath\('\/candidates\/:id'/)
  const profile = await read('src/screens/candidates/candidate-profile.tsx')
  assert.match(profile, /if \(!store\.workspaceLoaded\) return <WorkspaceLoading error=\{store\.workspaceError\} onRetry=\{store\.retryWorkspace\}/)
  // The Dashboard does not wait as a whole: it paints at once and each card fills in on its own (dashboard-first-paint.test.mjs).
  const dashboard = await read('src/screens/dashboard/dashboard.tsx')
  assert.doesNotMatch(dashboard, /WorkspaceLoading/)
  assert.match(loading, /const WORKSPACE_SLOW_MS = 15_000/)
})

// Render the loading component in isolation. The agency, theme and logo are used only by the full-screen splash.
const js = ts.transpileModule(loading, {
  fileName: 'page-loading.tsx',
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
}).outputText
const require = createRequire(import.meta.url)
const compiled = {}
new Function('require', 'exports', js)(name => name.startsWith('@/') ? {} : require(name), compiled)
const { WorkspaceLoading } = compiled
const render = (props) => renderToStaticMarkup(React.createElement(WorkspaceLoading, { onRetry: () => {}, error: null, ...props }))

test('the fullscreen Retry connection button waits six seconds on every attempt', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const slots = []
  let cursor = 0
  const hooks = {
    ...React,
    useState(initial) {
      const slot = cursor++
      slots[slot] ??= initial
      return [slots[slot], next => { slots[slot] = typeof next === 'function' ? next(slots[slot]) : next }]
    },
    useEffect(setup, deps) {
      const slot = cursor++, previous = slots[slot]
      if (previous && deps.every((value, i) => Object.is(value, previous.deps[i]))) return
      previous?.cleanup?.()
      slots[slot] = { deps, cleanup: setup() }
    },
  }
  const components = {}
  const mocks = {
    react: hooks,
    '@/shared/state/use-agency': { useAgency: () => ({ name: 'Agency' }) },
    '@/shared/lib/theme': { useTheme: () => ({ theme: 'light' }) },
    '@/shared/lib/brand-images': { brandLogoSrc: () => '/logo.svg' },
  }
  new Function('require', 'exports', 'window', js)(name => mocks[name] ?? require(name), components, { setTimeout, clearTimeout })
  const onRetry = t.mock.fn()
  function findButton(node) {
    if (!React.isValidElement(node)) return undefined
    if (node.type === 'button') return node
    return React.Children.toArray(node.props.children).map(findButton).find(Boolean)
  }
  function retryButton() {
    cursor = 0
    return findButton(components.PageLoading({ fullScreen: true, onRetry }))
  }
  for (let attempt = 1; attempt <= 2; attempt++) {
    assert.equal(retryButton(), undefined)
    t.mock.timers.tick(5999)
    assert.equal(retryButton(), undefined)
    t.mock.timers.tick(1)
    const button = retryButton()
    assert.equal(button.props.children, 'Retry connection')
    button.props.onClick()
    assert.equal(onRetry.mock.callCount(), attempt)
  }
  assert.equal(retryButton(), undefined)
})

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
